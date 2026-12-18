/**
 * Moves ALL data (database rows + uploaded files) from an old Neon database /
 * Vercel Blob store to a new one — e.g. when moving to another Vercel account.
 *
 * 1. Put the four values in `.env.migrate.local` (git-ignored, never commit it):
 *
 *      OLD_DATABASE_URL=postgres://…        (old project: DATABASE_URL_UNPOOLED / POSTGRES_URL_NON_POOLING)
 *      NEW_DATABASE_URL=postgres://…        (new project: the same variable)
 *      OLD_BLOB_READ_WRITE_TOKEN=vercel_blob_rw_…   (old project)
 *      NEW_BLOB_READ_WRITE_TOKEN=vercel_blob_rw_…   (new project)
 *
 * 2. Preview (changes nothing):   npm run data:migrate
 * 3. Copy for real:               npm run data:migrate -- --run
 *
 * The copy REPLACES everything in the new database (one transaction — on any
 * error the new database is left as it was). The old database and files are
 * only read, never changed. Re-running is safe.
 */
import fs from "node:fs";
import path from "node:path";
import { createPostgres, migrateDb } from "../src/lib/db/client";
import { copyAllData, rowCounts, type Conn } from "../src/lib/db/copy";

const ENV_FILE = path.join(process.cwd(), ".env.migrate.local");
if (fs.existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

const RUN = process.argv.includes("--run");
const { OLD_DATABASE_URL, NEW_DATABASE_URL, OLD_BLOB_READ_WRITE_TOKEN, NEW_BLOB_READ_WRITE_TOKEN } = process.env;

function fail(msg: string): never {
  console.error(`\n✗ ${msg}\n`);
  process.exit(1);
}
if (!OLD_DATABASE_URL || !NEW_DATABASE_URL) fail(`Set OLD_DATABASE_URL and NEW_DATABASE_URL in ${path.basename(ENV_FILE)} (see the top of this script).`);
const host = (u: string) => new URL(u).host;
if (host(OLD_DATABASE_URL) === host(NEW_DATABASE_URL) && new URL(OLD_DATABASE_URL).pathname === new URL(NEW_DATABASE_URL).pathname)
  fail("OLD_DATABASE_URL and NEW_DATABASE_URL point at the same database.");
const blobs = Boolean(OLD_BLOB_READ_WRITE_TOKEN && NEW_BLOB_READ_WRITE_TOKEN);
if (OLD_BLOB_READ_WRITE_TOKEN && !NEW_BLOB_READ_WRITE_TOKEN) fail("OLD_BLOB_READ_WRITE_TOKEN is set but NEW_BLOB_READ_WRITE_TOKEN is not.");

async function connect(url: string): Promise<Conn & { end: () => Promise<void> }> {
  const { Client } = await import("pg");
  const c = new Client({ connectionString: url });
  await c.connect();
  return c as never;
}

console.log(`\nOld database: ${host(OLD_DATABASE_URL)}\nNew database: ${host(NEW_DATABASE_URL)}\nFiles:        ${blobs ? "copy from old Blob store to new" : "skipped (no Blob tokens set)"}\n`);

const oldDb = await connect(OLD_DATABASE_URL);
const oldCounts = await rowCounts(oldDb);
const nonEmpty = [...oldCounts].filter(([, n]) => n > 0);
console.log(`Old database: ${oldCounts.size} tables, ${nonEmpty.reduce((s, [, n]) => s + n, 0)} rows`);
for (const [t, n] of nonEmpty) console.log(`  ${t}: ${n}`);

const fileRows = (
  await oldDb.query(`select storage_key, content_type from files where driver = 'vercel-blob'`)
).rows as { storage_key: string; content_type: string }[];
console.log(`Uploaded files in old Blob store: ${fileRows.length}`);

if (!RUN) {
  console.log(`\nPreview only — nothing was changed. To copy, run:  npm run data:migrate -- --run\n`);
  await oldDb.end();
  process.exit(0);
}

// 1. Schema on the new database (same migrations the app deploys with)
console.log(`\n→ Preparing new database schema…`);
const newDrizzle = await createPostgres(NEW_DATABASE_URL);
await migrateDb(newDrizzle, "postgres");

// 2. Rows
console.log(`→ Copying rows…`);
const newDb = await connect(NEW_DATABASE_URL);
await copyAllData(oldDb, newDb, console.log);

const newCounts = await rowCounts(newDb);
const mismatched = [...oldCounts].filter(([t, n]) => newCounts.get(t) !== n);
if (mismatched.length) fail(`Row counts differ after copy: ${mismatched.map(([t]) => t).join(", ")}`);
console.log(`✓ Database copied — all ${oldCounts.size} tables match`);

// 3. Uploaded files (same pathnames, so the copied `files` rows keep working)
if (blobs) {
  console.log(`→ Copying ${fileRows.length} uploaded files…`);
  const { get, put } = await import("@vercel/blob");
  let copied = 0;
  const missing: string[] = [];
  for (const f of fileRows) {
    const res = await get(f.storage_key, { access: "private", token: OLD_BLOB_READ_WRITE_TOKEN });
    if (!res || res.statusCode !== 200) {
      missing.push(f.storage_key);
      continue;
    }
    const body = Buffer.from(await new Response(res.stream).arrayBuffer());
    await put(f.storage_key, body, { access: "private", contentType: f.content_type, addRandomSuffix: false, allowOverwrite: true, token: NEW_BLOB_READ_WRITE_TOKEN });
    if (++copied % 25 === 0) console.log(`  ${copied}/${fileRows.length}`);
  }
  console.log(`✓ Files copied: ${copied}${missing.length ? ` — ${missing.length} not found in the old store (already deleted there): ${missing.join(", ")}` : ""}`);
}

await oldDb.end();
await newDb.end();
console.log(`\nDone. Deploy the new Vercel project (or redeploy) and sign in to check.\n`);
process.exit(0);
