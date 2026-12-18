/**
 * Copies every row of the `public` schema from one PostgreSQL database to
 * another with the same schema (used to move between Neon databases / Vercel
 * accounts — see scripts/migrate-data.mts).
 *
 * Values travel as their PostgreSQL text form (`col::text`) and are cast back
 * by the target column type, so dates, timestamps, JSON, enums and arrays
 * round-trip exactly. Tables are copied parent-first (foreign-key order);
 * self-referencing rows (support_messages replies) are inserted parent-first.
 *
 * No `server-only` import: used by a CLI script and tests.
 */

/** A single connection (pg Client or PGlite). Must be one connection so BEGIN/COMMIT apply. */
export type Conn = { query: (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> };

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

export async function listTables(c: Conn): Promise<string[]> {
  const r = await c.query(`select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1`);
  return r.rows.map((x) => String(x.table_name));
}

async function columns(c: Conn, table: string): Promise<string[]> {
  const r = await c.query(
    `select column_name from information_schema.columns where table_schema = 'public' and table_name = $1 and is_generated = 'NEVER' order by ordinal_position`,
    [table],
  );
  return r.rows.map((x) => String(x.column_name));
}

type Fk = { table: string; ref: string; cols: string[]; refCols: string[] };

async function foreignKeys(c: Conn): Promise<Fk[]> {
  const r = await c.query(`
    select c.conrelid::regclass::text as tbl, c.confrelid::regclass::text as ref,
           (select array_agg(a.attname::text order by k.ord) from unnest(c.conkey) with ordinality k(n, ord) join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.n)::text as cols,
           (select array_agg(a.attname::text order by k.ord) from unnest(c.confkey) with ordinality k(n, ord) join pg_attribute a on a.attrelid = c.confrelid and a.attnum = k.n)::text as refcols
    from pg_constraint c join pg_namespace n on n.oid = c.connamespace
    where c.contype = 'f' and n.nspname = 'public'`);
  const arr = (v: unknown) => String(v).replace(/^\{|\}$/g, "").split(",").map((s) => s.replace(/^"|"$/g, ""));
  const strip = (t: unknown) => String(t).replace(/^public\./, "").replace(/^"|"$/g, "");
  return r.rows.map((x) => ({ table: strip(x.tbl), ref: strip(x.ref), cols: arr(x.cols), refCols: arr(x.refcols) }));
}

/** Parents before children. Throws on a cycle between different tables. */
export function copyOrder(tables: string[], fks: Fk[]): string[] {
  const deps = new Map(tables.map((t) => [t, new Set<string>()]));
  for (const f of fks) if (f.table !== f.ref && deps.has(f.table) && deps.has(f.ref)) deps.get(f.table)!.add(f.ref);
  const out: string[] = [];
  const done = new Set<string>();
  while (out.length < tables.length) {
    const ready = tables.filter((t) => !done.has(t) && [...deps.get(t)!].every((d) => done.has(d)));
    if (!ready.length) throw new Error(`Foreign-key cycle between: ${tables.filter((t) => !done.has(t)).join(", ")}`);
    for (const t of ready) (out.push(t), done.add(t));
  }
  return out;
}

/** Orders rows so a row referenced through a self-FK is inserted before rows pointing at it. */
function parentFirst(rows: Record<string, string | null>[], self: Fk[]): Record<string, string | null>[] {
  if (!self.length) return rows;
  const key = (r: Record<string, string | null>, cols: string[]) => cols.map((c) => r[c]).join("\u0000");
  const pending = [...rows];
  const out: typeof rows = [];
  const inserted = self.map(() => new Set<string>());
  const present = self.map((f) => new Set(rows.map((r) => key(r, f.refCols))));
  while (pending.length) {
    const before = pending.length;
    for (let i = 0; i < pending.length; ) {
      const r = pending[i];
      const ok = self.every((f, j) => f.cols.some((c) => r[c] === null) || !present[j].has(key(r, f.cols)) || inserted[j].has(key(r, f.cols)));
      if (ok) {
        out.push(r);
        self.forEach((f, j) => inserted[j].add(key(r, f.refCols)));
        pending.splice(i, 1);
      } else i++;
    }
    if (pending.length === before) throw new Error("Self-referencing rows form a cycle");
  }
  return out;
}

export type CopyReport = { table: string; rows: number }[];

/**
 * Replaces ALL data in `target`'s public tables with `source`'s, inside one
 * transaction on the target (any failure rolls back and leaves it unchanged).
 * The target must already have the schema (run migrations first).
 */
export async function copyAllData(source: Conn, target: Conn, log: (m: string) => void = () => {}): Promise<CopyReport> {
  const srcTables = await listTables(source);
  const dstTables = new Set(await listTables(target));
  const missing = srcTables.filter((t) => !dstTables.has(t));
  if (missing.length) throw new Error(`Target database is missing tables: ${missing.join(", ")} — run migrations on it first.`);

  const fks = await foreignKeys(target);
  const order = copyOrder(srcTables, fks);
  const report: CopyReport = [];

  await target.query("begin");
  try {
    await target.query(`truncate ${[...dstTables].map(ident).join(", ")} cascade`);
    for (const table of order) {
      const dstCols = new Set(await columns(target, table));
      const cols = (await columns(source, table)).filter((c) => dstCols.has(c));
      const sel = cols.map((c) => `${ident(c)}::text as ${ident(c)}`).join(", ");
      const { rows } = await source.query(`select ${sel} from ${ident(table)}`);
      const ordered = parentFirst(rows as Record<string, string | null>[], fks.filter((f) => f.table === table && f.ref === table));
      const batch = Math.max(1, Math.floor(30000 / Math.max(cols.length, 1)));
      for (let i = 0; i < ordered.length; i += batch) {
        const chunk = ordered.slice(i, i + batch);
        const params: unknown[] = [];
        const values = chunk.map((r) => `(${cols.map((c) => (params.push(r[c]), `$${params.length}`)).join(", ")})`).join(", ");
        await target.query(`insert into ${ident(table)} (${cols.map(ident).join(", ")}) values ${values}`, params);
      }
      report.push({ table, rows: ordered.length });
      if (ordered.length) log(`  ${table}: ${ordered.length}`);
    }
    await target.query("commit");
  } catch (e) {
    await target.query("rollback").catch(() => {});
    throw e;
  }
  return report;
}

export async function rowCounts(c: Conn): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const t of await listTables(c)) {
    const r = await c.query(`select count(*)::int as n from ${ident(t)}`);
    out.set(t, Number(r.rows[0].n));
  }
  return out;
}
