import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { issueScanReceipt, readScanReceipt } from "../lib/scan-receipt";
import { prisma } from "../lib/prisma";
import { verifyEmailCode, verifyEmailToken, issueEmailVerification } from "../lib/email-verification";
import { authOptions } from "../lib/auth";
import { POST as register } from "../app/api/auth/register/route";
import { OCRQueue } from "../lib/parser/ocr-queue";
import { POST as resendVerification } from "../app/api/auth/resend-verification/route";
import { saveUploadedFile, deleteUploadedFile } from "../lib/files";
import { publicUserSelect } from "../lib/public-user";
import { requireWorkspaceAccess } from "../lib/permissions";

function mockDelegate<T extends (...args: never[]) => unknown>(t: TestContext, delegate: object, name: string, fn: T) {
  const previous = Object.getOwnPropertyDescriptor(delegate, name);
  const mocked = t.mock.fn(fn);
  Object.defineProperty(delegate, name, { value: mocked, configurable: true, writable: true });
  t.after(() => { if (previous) Object.defineProperty(delegate, name, previous); else Reflect.deleteProperty(delegate, name); });
  return mocked;
}

test("scan results cannot be forged, reused for another file/user, or used after expiry", (t) => {
  const original = process.env.NEXTAUTH_SECRET;
  process.env.NEXTAUTH_SECRET = "test-secret-only";
  t.after(() => { if (original === undefined) delete process.env.NEXTAUTH_SECRET; else process.env.NEXTAUTH_SECRET = original; });
  const file = Buffer.from("cv-file");
  const receipt = issueScanReceipt("user1", file, "AI transcript");
  assert.equal(readScanReceipt(receipt, "user1", file), "AI transcript");
  assert.equal(readScanReceipt(receipt, "other", file), null);
  assert.equal(readScanReceipt(receipt, "user1", Buffer.from("other CV")), null);
  assert.equal(readScanReceipt(receipt.replace(/^./, "X"), "user1", file), null);
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 3_600_001);
  assert.equal(readScanReceipt(receipt, "user1", file), null);
});

test("uploaded CVs are private, use collision-resistant names and clean up", async () => {
  const workspace = `test-${Date.now()}`;
  const files: string[] = [];
  try {
    const results = await Promise.all([saveUploadedFile(workspace, "cv.txt", Buffer.from("one")), saveUploadedFile(workspace, "cv.txt", Buffer.from("two"))]);
    files.push(...results);
    assert.notEqual(results[0], results[1]);
    assert.equal(await fs.readFile(path.join(process.cwd(), "data", results[0]), "utf8"), "one");
    await assert.rejects(fs.stat(path.join(process.cwd(), "public", results[0])), { code: "ENOENT" });
    await assert.rejects(deleteUploadedFile("/uploads/../../package.json"), /INVALID_UPLOAD_PATH/);
  } finally {
    for (const file of files) await deleteUploadedFile(file);
    await fs.rmdir(path.join(process.cwd(), "data", "uploads", workspace));
  }
});

test("public user fields exclude credentials and verification secrets", () => {
  assert.deepEqual(Object.keys(publicUserSelect).sort(), ["email", "id", "name", "role"]);
});

test("workspace file access denies outsiders and permits members", async (t) => {
  const state: { member: unknown } = { member: null };
  mockDelegate(t, prisma.workspaceMember, "findUnique", async () => state.member);
  await assert.rejects(requireWorkspaceAccess("workspace", "outsider", "USER"), /FORBIDDEN/);
  state.member = { role: "HR", workspace: { id: "workspace" } };
  assert.equal((await requireWorkspaceAccess("workspace", "member", "USER")).membershipRole, "HR");
});

test("email code has five attempts and cannot be replayed; no real DB or email is used", async (t) => {
  const hash = createHash("sha256").update("123456").digest("hex");
  const state: Record<string, unknown> = { id: "test", email: "test@example.com", name: "Test", emailVerifiedAt: null, emailVerificationTokenHash: `token:${hash}:0`, emailVerificationTokenExpiresAt: new Date(Date.now() + 900_000) };
  mockDelegate(t, prisma.user, "findUnique", async () => ({ ...state }));
  mockDelegate(t, prisma.user, "updateMany", async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
    if (state.emailVerificationTokenHash !== where.emailVerificationTokenHash || state.emailVerifiedAt) return { count: 0 };
    Object.assign(state, data);
    return { count: 1 };
  });
  for (let i = 0; i < 5; i++) assert.equal((await verifyEmailCode("test@example.com", "999999")).status, "invalid");
  assert.equal((await verifyEmailCode("test@example.com", "123456")).status, "locked");
  state.emailVerificationTokenHash = `token:${hash}:0`;
  assert.equal((await verifyEmailCode("test@example.com", "123456")).status, "verified");
  assert.equal(state.emailVerificationTokenHash, null);
  assert.equal((await verifyEmailCode("test@example.com", "123456")).status, "already_verified");
});

test("concurrent verification cannot reserve the same attempt twice", async (t) => {
  const state = { id: "test", email: "test@example.com", name: "Test", emailVerifiedAt: null, emailVerificationTokenHash: "token:hash:4", emailVerificationTokenExpiresAt: new Date(Date.now() + 900_000) };
  mockDelegate(t, prisma.user, "findUnique", async () => ({ ...state }));
  let writes = 0;
  mockDelegate(t, prisma.user, "updateMany", async ({ where, data }: { where: { emailVerificationTokenHash: string }; data: { emailVerificationTokenHash: string } }) => {
    if (where.emailVerificationTokenHash !== state.emailVerificationTokenHash) return { count: 0 };
    state.emailVerificationTokenHash = data.emailVerificationTokenHash;
    writes++;
    return { count: 1 };
  });
  await Promise.all([verifyEmailCode(state.email, "999999"), verifyEmailCode(state.email, "999999")]);
  assert.equal(writes, 1);
  assert.equal((await verifyEmailCode(state.email, "999999")).status, "locked");
});

test("resend cooldown is persisted and does not send mail when denied", async (t) => {
  mockDelegate(t, prisma.user, "updateMany", async () => ({ count: 0 }));
  await assert.rejects(issueEmailVerification({ id: "test", email: "test@example.com", name: "Test" }), /VERIFICATION_COOLDOWN/);
});

test("re-registering an unverified account cannot replace password or reset verification", async (t) => {
  mockDelegate(t, prisma.user, "findUnique", async () => ({ id: "existing", emailVerifiedAt: null }));
  const update = mockDelegate(t, prisma.user, "update", async () => { throw new Error("must not update"); });
  const issue = mockDelegate(t, prisma.user, "updateMany", async () => { throw new Error("must not reset code"); });
  const response = await register(new Request("http://localhost/api/auth/register", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Attacker", email: "existing@example.com", password: "Different123!", confirmPassword: "Different123!" }),
  }));
  assert.equal(response.status, 409);
  assert.equal(update.mock.callCount(), 0);
  assert.equal(issue.mock.callCount(), 0);
});

test("JWT rechecks the account, removes stale admin role and invalidates deleted users", async (t) => {
  const jwt = authOptions.callbacks!.jwt!;
  const sessionCallback = authOptions.callbacks!.session!;
  const state: { current: unknown } = { current: { id: "user", role: "USER", name: "Test", email: "test@example.com", emailVerifiedAt: new Date(), password: "test-hash" } };
  mockDelegate(t, prisma.user, "findUnique", async () => state.current);
  const params = () => ({ token: { id: "user", sub: "user", role: "ADMIN", credentialVersion: createHash("sha256").update("test-hash").digest("hex") } } as Parameters<typeof jwt>[0]);
  assert.equal((await jwt(params())).role, "USER");
  state.current = null;
  const token = await jwt(params());
  assert.equal(token.sub, undefined);
  const session = await sessionCallback({ token, session: { expires: new Date().toISOString(), user: { id: "user", name: "Test", email: "test@example.com", role: "ADMIN" } } } as Parameters<typeof sessionCallback>[0]);
  assert.equal(session.user, undefined);
});

test("password change invalidates the old JWT while a fresh login works", async (t) => {
  const jwt = authOptions.callbacks!.jwt!;
  const user = { id: "user", role: "USER" as const, name: "Test", email: "test@example.com", emailVerifiedAt: new Date(), password: "old-bcrypt-hash" };
  mockDelegate(t, prisma.user, "findUnique", async () => ({ ...user }));
  const initial = await jwt({ token: { id: "user", sub: "user", role: "USER" }, user, account: null });
  assert.ok(initial.credentialVersion);
  assert.equal((await jwt({ token: { ...initial } } as Parameters<typeof jwt>[0])).sub, "user");
  user.password = "new-bcrypt-hash";
  assert.equal((await jwt({ token: { ...initial } } as Parameters<typeof jwt>[0])).sub, undefined);
  const fresh = await jwt({ token: { id: "user", sub: "user", role: "USER" }, user, account: null });
  assert.equal(fresh.sub, "user");
  assert.notEqual(fresh.credentialVersion, initial.credentialVersion);
});

test("resend reports provider and network failures, and releases only its own unsent code", async (t) => {
  const original = { EMAIL_PROVIDER: process.env.EMAIL_PROVIDER, EMAIL_FROM: process.env.EMAIL_FROM, BREVO_API_KEY: process.env.BREVO_API_KEY };
  Object.assign(process.env, { EMAIL_PROVIDER: "brevo", EMAIL_FROM: "test@example.com", BREVO_API_KEY: "synthetic-test-key" });
  t.after(() => { for (const [key, value] of Object.entries(original)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  mockDelegate(t, prisma.user, "findUnique", async () => ({ id: "user", name: "Test", email: "test@example.com", emailVerifiedAt: null }));
  const updates: Array<{ where: Record<string, unknown>; data: Record<string, unknown> }> = [];
  mockDelegate(t, prisma.user, "updateMany", async (input: { where: Record<string, unknown>; data: Record<string, unknown> }) => { updates.push(input); return { count: 1 }; });
  t.mock.method(console, "error", () => {});
  let networkFailure = false;
  t.mock.method(globalThis, "fetch", async (_url: string | URL | Request, options?: RequestInit) => {
    assert.ok(options?.signal);
    if (networkFailure) throw new Error("network failure");
    return new Response("synthetic failure", { status: 503 });
  });
  for (const network of [false, true]) {
    networkFailure = network;
    const response = await resendVerification(new Request("http://localhost/api/auth/resend-verification", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "test@example.com" }) }));
    assert.equal(response.status, 503);
    const payload = await response.json();
    assert.equal(payload.success, false);
    assert.equal(payload.emailSent, false);
    assert.equal(updates.at(-1)?.data.emailVerificationTokenHash, null);
    assert.ok(updates.at(-1)?.where.emailVerificationTokenHash);
  }
});

test("registration email failure preserves a verification continuation instead of requiring another signup", async (t) => {
  const original = { EMAIL_PROVIDER: process.env.EMAIL_PROVIDER, EMAIL_FROM: process.env.EMAIL_FROM, BREVO_API_KEY: process.env.BREVO_API_KEY };
  Object.assign(process.env, { EMAIL_PROVIDER: "brevo", EMAIL_FROM: "test@example.com", BREVO_API_KEY: "synthetic-test-key" });
  t.after(() => { for (const [key, value] of Object.entries(original)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  mockDelegate(t, prisma.user, "findUnique", async () => null);
  mockDelegate(t, prisma.user, "create", async () => ({ id: "test", email: "test@example.com", name: "Test" }));
  mockDelegate(t, prisma.user, "updateMany", async () => ({ count: 1 }));
  t.mock.method(globalThis, "fetch", async () => new Response("synthetic failure", { status: 503 }));
  t.mock.method(console, "error", () => {});
  const response = await register(new Request("http://localhost/api/auth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Test", email: "test@example.com", password: "Password123!", confirmPassword: "Password123!" }) }));
  assert.equal(response.status, 503);
  const result = await response.json();
  assert.equal(result.requiresEmailVerification, true);
  assert.equal(result.email, "test@example.com");
  assert.equal(result.emailSent, false);
});

test("expired code and token requests never clear a concurrently renewed code", async (t) => {
  const old = { id: "user", name: "Test", email: "test@example.com", emailVerifiedAt: null, emailVerificationTokenHash: "old", emailVerificationTokenExpiresAt: new Date(Date.now() - 1000) };
  mockDelegate(t, prisma.user, "findUnique", async () => old);
  mockDelegate(t, prisma.user, "findFirst", async () => old);
  const update = mockDelegate(t, prisma.user, "update", async () => { throw new Error("must not clear fresh code"); });
  const updateMany = mockDelegate(t, prisma.user, "updateMany", async () => { throw new Error("must not clear fresh code"); });
  assert.equal((await verifyEmailCode(old.email, "123456")).status, "expired");
  assert.equal((await verifyEmailToken("old-token")).status, "expired");
  assert.equal(update.mock.callCount(), 0);
  assert.equal(updateMany.mock.callCount(), 0);
});

test("token confirmation cannot confirm a token replaced by resend", async (t) => {
  mockDelegate(t, prisma.user, "findFirst", async () => ({ id: "user", name: "Test", email: "test@example.com", emailVerifiedAt: null, emailVerificationTokenHash: "old", emailVerificationTokenExpiresAt: new Date(Date.now() + 60000) }));
  mockDelegate(t, prisma.user, "updateMany", async ({ where }: { where: { emailVerificationTokenHash: string } }) => {
    assert.equal(where.emailVerificationTokenHash, "old");
    return { count: 0 };
  });
  assert.equal((await verifyEmailToken("old-token")).status, "invalid");
});

test("OCR queue rejects overload, aborts stuck tasks and recovers for the next file", async () => {
  const queue = new OCRQueue(2, 1000, 20);
  let aborted = false;
  const first = queue.run((signal) => new Promise<never>(() => { signal.addEventListener("abort", () => { aborted = true; }); }));
  const rejection = assert.rejects(first, /OCR_TIMEOUT/);
  const second = queue.run(async () => "next file");
  await assert.rejects(queue.run(async () => "overflow"), /OCR_BUSY/);
  await rejection;
  assert.equal(aborted, true);
  assert.equal(await second, "next file");
  await queue.drain();
});

test("OCR queue expires waiting files without executing them", async () => {
  const queue = new OCRQueue(2, 10, 60);
  const first = assert.rejects(queue.run(() => new Promise<never>(() => {})), /OCR_TIMEOUT/);
  let executed = false;
  await assert.rejects(queue.run(async () => { executed = true; }), /OCR_QUEUE_TIMEOUT/);
  await first;
  await queue.drain();
  assert.equal(executed, false);
});
