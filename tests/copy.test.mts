import { test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { address, at, firstService, makeUser, settings, testDb } from "./helpers";
import * as t from "../src/lib/db/schema";
import { assignProfessional, createBooking, respondToAssignment, transition } from "../src/lib/booking/service";
import { copyAllData, listTables, type Conn } from "../src/lib/db/copy";

const conn = (db: unknown) => (db as { $client: Conn }).$client;

async function snapshot(c: Conn) {
  const out: Record<string, string[]> = {};
  for (const table of await listTables(c)) {
    const r = await c.query(`select x::text as v from "${table}" x order by 1`);
    out[table] = r.rows.map((row) => String(row.v));
  }
  return out;
}

test("copyAllData moves every row exactly, parent rows first, and replaces existing target data", async () => {
  const source = await testDb();
  const tz = settings.timezone;
  const svc = await firstService(source);
  const admin = await makeUser(source, "admin");
  const customer = await makeUser(source, "customer");
  const employee = await makeUser(source, "employee", { approved: true, serviceId: svc.id });
  const b = await createBooking(source, { customerId: customer.id, serviceId: svc.id, careType: "one-time", durationMinutes: 240, start: at(4, 9), address, source: "customer", createdBy: customer.id }, settings);
  await transition(source, b.id, "pending_assignment", { actor: "admin", userId: admin.id });
  const { assignment } = await assignProfessional(source, b.id, employee.id, admin.id, tz);
  await respondToAssignment(source, assignment.id, employee.id, true);

  // A reply whose physical row comes BEFORE its parent (updating the parent moves its tuple to the end).
  const [parent] = await source.insert(t.supportMessages).values({ userId: customer.id, body: "Question", subject: "Hi" }).returning();
  await source.insert(t.supportMessages).values({ parentId: parent.id, authorId: admin.id, isStaff: true, body: "Answer" });
  await source.update(t.supportMessages).set({ body: "Question (edited)" }).where(eq(t.supportMessages.id, parent.id));

  const target = await testDb(); // already has its own seeded reference rows + a user that must be replaced
  await makeUser(target, "customer");

  const report = await copyAllData(conn(source), conn(target));
  assert.ok(report.length >= 40);
  assert.deepEqual(await snapshot(conn(target)), await snapshot(conn(source)), "target is an exact copy");

  // Re-running is safe and still exact.
  await copyAllData(conn(source), conn(target));
  assert.deepEqual(await snapshot(conn(target)), await snapshot(conn(source)));

  // The overlap guard still works on copied schedules.
  const [sched] = await target.select().from(t.employeeSchedules).where(eq(t.employeeSchedules.employeeId, employee.id));
  await assert.rejects(target.insert(t.employeeSchedules).values({ ...sched, id: undefined, bookingId: null } as never));
});

test("copyAllData rolls back and leaves the target unchanged when the target schema is missing", async () => {
  const source = await testDb();
  const { createPglite } = await import("../src/lib/db/client");
  const empty = await createPglite();
  await assert.rejects(copyAllData(conn(source), conn(empty)), /missing tables/);
});
