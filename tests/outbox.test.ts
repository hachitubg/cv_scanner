import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { prisma } from "../lib/prisma";
import { processEmailOutbox } from "../lib/email-outbox";
import { writeCandidate } from "../lib/candidate-write";
import { updateAdminResource } from "../lib/system-admin";

function mock<T extends (...args: never[]) => unknown>(t: TestContext, object: object, key: string, fn: T) {
  const original = Object.getOwnPropertyDescriptor(object, key);
  const result = t.mock.fn(fn);
  Object.defineProperty(object, key, { value: result, configurable: true, writable: true });
  t.after(() => { if (original) Object.defineProperty(object, key, original); else Reflect.deleteProperty(object, key); });
  return result;
}

function harness(t: TestContext) {
  const original = { EMAIL_PROVIDER: process.env.EMAIL_PROVIDER, EMAIL_FROM: process.env.EMAIL_FROM, BREVO_API_KEY: process.env.BREVO_API_KEY };
  Object.assign(process.env, { EMAIL_PROVIDER: "brevo", EMAIL_FROM: "test@example.com", BREVO_API_KEY: "test-only" });
  t.after(() => { for (const [key, value] of Object.entries(original)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  t.mock.method(console, "error", () => {});
  const job = { id: randomUUID(), candidateId: "candidate", recipientUserId: "manager", status: "PENDING", attempts: 0, nextAttemptAt: new Date(0), leaseUntil: null as Date | null, leaseToken: null as string | null, sentAt: null as Date | null, lastError: null as string | null };
  const state = { managerRole: "MANAGER", candidateStatus: "OFFER", providerStatus: 503, sends: 0, duplicate: false };
  const due = () => job.status === "PENDING" && job.nextAttemptAt <= new Date() || job.status === "SENDING" && !!job.leaseUntil && job.leaseUntil < new Date();
  mock(t, prisma.emailOutbox, "findMany", async () => due() ? [{ ...job }] : []);
  mock(t, prisma.emailOutbox, "updateMany", async ({ where, data }: { where: { leaseToken?: string; status?: string; OR?: unknown }; data: Record<string, unknown> }) => {
    if (where.OR && !due() || where.leaseToken && where.leaseToken !== job.leaseToken || where.status && where.status !== job.status) return { count: 0 };
    for (const [key, value] of Object.entries(data)) {
      if (key === "attempts") job.attempts++;
      else Object.assign(job, { [key]: value });
    }
    return { count: 1 };
  });
  mock(t, prisma.candidate, "findUnique", async () => ({ id: "candidate", workspaceId: "workspace", status: state.candidateStatus, fullName: "Synthetic candidate", position: "Engineer", email: "candidate@example.com", workspace: { name: "Test" } }));
  mock(t, prisma.workspaceMember, "findUnique", async () => ({ role: state.managerRole, user: { name: "Test manager", email: "manager@example.com", emailVerifiedAt: new Date() } }));
  t.mock.method(globalThis, "fetch", async (_url: string | URL | Request, options?: RequestInit) => {
    state.sends++;
    const body = JSON.parse(String(options?.body));
    assert.equal(body.headers.idempotencyKey, job.id);
    if (state.duplicate) return Response.json({ code: "duplicate_parameter", message: "Email for the idempotency key has already been processed" }, { status: 400 });
    return new Response("synthetic", { status: state.providerStatus });
  });
  return { job, state };
}

test("failed Offer email remains pending and a later worker run can send it", async (t) => {
  const { job, state } = harness(t);
  assert.equal((await processEmailOutbox()).sent, 0);
  assert.equal(job.status, "PENDING");
  assert.equal(job.attempts, 1);
  assert.ok(job.nextAttemptAt > new Date());
  job.nextAttemptAt = new Date(0);
  state.providerStatus = 201;
  assert.equal((await processEmailOutbox()).sent, 1);
  assert.equal(job.status, "SENT");
  assert.ok(job.sentAt);
  await processEmailOutbox();
  assert.equal(state.sends, 2);
});

test("expired sending lease is recovered and two workers do not claim the same live lease", async (t) => {
  const { job, state } = harness(t);
  job.status = "SENDING";
  job.leaseToken = "crashed-worker";
  job.leaseUntil = new Date(0);
  state.providerStatus = 201;
  const results = await Promise.all([processEmailOutbox(), processEmailOutbox()]);
  assert.equal(results.reduce((sum, result) => sum + result.sent, 0), 1);
  assert.equal(state.sends, 1);
});

test("obsolete approval jobs and revoked managers are cancelled without sending", async (t) => {
  const { job, state } = harness(t);
  state.managerRole = "HR";
  await processEmailOutbox();
  assert.equal(job.status, "CANCELLED");
  job.status = "PENDING";
  state.managerRole = "MANAGER";
  state.candidateStatus = "HIRE";
  await processEmailOutbox();
  assert.equal(job.status, "CANCELLED");
  assert.equal(state.sends, 0);
});

test("provider-confirmed duplicate delivery completes a recovered job", async (t) => {
  const { job, state } = harness(t);
  state.duplicate = true;
  assert.equal((await processEmailOutbox()).sent, 1);
  assert.equal(job.status, "SENT");
});

test("Offer transition creates jobs per manager within the candidate transaction", async (t) => {
  const events: Array<Record<string, string>> = [];
  const candidate = { id: "candidate", workspaceId: "workspace", status: "OFFER", updatedAt: new Date() };
  mock(t, prisma, "$transaction", async (fn: (tx: unknown) => Promise<unknown>) => fn({
    candidate: { updateMany: async () => ({ count: 1 }), findUniqueOrThrow: async () => candidate },
    workspaceMember: { findMany: async () => [{ userId: "manager1" }, { userId: "manager2" }] },
    emailOutbox: { create: async ({ data }: { data: Record<string, string> }) => { events.push(data); } },
  }));
  await writeCandidate({ id: "candidate", status: "INTERVIEW", updatedAt: new Date(0) }, { status: "OFFER" });
  assert.equal(events.length, 2);
  assert.notEqual(events[0].eventKey, events[1].eventKey);
  await writeCandidate({ id: "candidate", status: "OFFER", updatedAt: new Date(0) }, { notes: "No new transition" });
  assert.equal(events.length, 2);
});

test("two system admins demoting each other cannot leave zero admins", async (t) => {
  const users: Record<string, { id: string; role: string }> = { A: { id: "A", role: "ADMIN" }, B: { id: "B", role: "ADMIN" } };
  let tail: Promise<unknown> = Promise.resolve();
  mock(t, prisma, "$transaction", (fn: (tx: unknown) => Promise<unknown>) => {
    const next = tail.then(() => fn({ user: {
      updateMany: async () => ({ count: 1 }),
      findUnique: async ({ where }: { where: { id: string } }) => ({ ...users[where.id] }),
      count: async () => Object.values(users).filter((user) => user.role === "ADMIN").length,
      update: async ({ where, data }: { where: { id: string }; data: { role: string } }) => {
        users[where.id].role = data.role;
        return { ...users[where.id], _count: { workspaceMembers: 0 } };
      },
    } }));
    tail = next.catch(() => undefined);
    return next;
  });
  const result = await Promise.allSettled([updateAdminResource("users", "A", { role: "USER" }, "B"), updateAdminResource("users", "B", { role: "USER" }, "A")]);
  assert.equal(result.filter((item) => item.status === "fulfilled").length, 1);
  assert.equal(Object.values(users).filter((user) => user.role === "ADMIN").length, 1);
});
