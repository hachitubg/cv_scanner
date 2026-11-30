import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { proxy } from "../proxy";
import { prisma } from "../lib/prisma";
import { updateAdminResource } from "../lib/system-admin";
import { acceptWorkspaceInvitation } from "../lib/workspace-invitations";
import { writeCandidate } from "../lib/candidate-write";
import { deleteWorkspaceWithFiles } from "../lib/workspace-delete";
import { recoverWorkspaceDeletion, workspaceCleanupRoot, workspaceFileRoots } from "../lib/workspace-file-recovery";
import { deleteUserSafely } from "../lib/user-delete";
import { writeWorkspaceMember } from "../lib/member-write";
import { experienceYearsSchema, formExperienceYearsSchema, workMonthSchema, workDateSchema } from "../lib/input-validation";

function mock<T extends (...args: never[]) => unknown>(t: TestContext, object: object, key: string, fn: T) {
  const original = Object.getOwnPropertyDescriptor(object, key);
  const result = t.mock.fn(fn);
  Object.defineProperty(object, key, { value: result, configurable: true, writable: true });
  t.after(() => { if (original) Object.defineProperty(object, key, original); else Reflect.deleteProperty(object, key); });
  return result;
}

test("invitation token and other query parameters survive login redirect", async () => {
  const response = await proxy(new NextRequest("http://localhost/workspace-invitations/accept?token=synthetic&extra=test"));
  const login = new URL(response.headers.get("location")!);
  assert.equal(login.searchParams.get("callbackUrl"), "/workspace-invitations/accept?token=synthetic&extra=test");
});

test("proxy delegates API authentication without redirecting API callers to login HTML", async () => {
  for (const route of ["/api/candidates", "/api/workspaces", "/api/admin/monitor", "/api/gemini/models", "/api/preferences/candidates-table-columns"]) {
    const response = await proxy(new NextRequest(`http://localhost${route}`));
    assert.equal(response.headers.get("location"), null);
    assert.equal(response.headers.get("x-middleware-next"), "1");
  }
});

test("experience validation rejects negative, fractional, nonnumeric and excessive values", () => {
  for (const value of [-1, 1.5, 81, Infinity, NaN]) assert.equal(experienceYearsSchema.safeParse(value).success, false);
  for (const value of ["-5", "1.5", "1e100", "abc"]) assert.equal(formExperienceYearsSchema.safeParse(value).success, false);
  assert.equal(formExperienceYearsSchema.parse(""), null);
  assert.equal(formExperienceYearsSchema.parse("   "), null);
  assert.equal(formExperienceYearsSchema.parse(null), null);
  assert.equal(formExperienceYearsSchema.parse("0"), 0);
  assert.equal(formExperienceYearsSchema.parse("80"), 80);
});

test("todo dates validate calendar months and leap years", () => {
  for (const value of ["2026-00", "2026-13", "2026-99", "2026-1"]) assert.equal(workMonthSchema.safeParse(value).success, false);
  assert.equal(workMonthSchema.parse("2026-12"), "2026-12");
  for (const value of ["2026-02-29", "2026-04-31", "2026-13-01"]) assert.equal(workDateSchema.safeParse(value).success, false);
  assert.equal(workDateSchema.parse("2024-02-29"), "2024-02-29");
});

test("admin PATCH preserves omitted fields and still allows an explicit clear", async (t) => {
  const state = { id: "test", updatedAt: new Date(), status: "NEW", fullName: "Original name", email: "original@example.com", notes: "Original notes", workspace: { name: "Test" }, hr: { name: "HR" }, project: null };
  mock(t, prisma.candidate, "findUnique", async () => ({ ...state }));
  const history: unknown[] = [];
  mock(t, prisma, "$transaction", async (fn: (tx: unknown) => Promise<unknown>) => fn({
    candidate: {
      updateMany: async ({ data }: { data: Record<string, unknown> }) => {
        Object.assign(state, Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)));
        return { count: 1 };
      },
      findUniqueOrThrow: async () => ({ ...state }),
    }, statusHistory: { create: async (input: unknown) => { history.push(input); } },
  }));
  await updateAdminResource("candidates", "test", { status: "INTERVIEW" }, "admin");
  assert.equal(state.fullName, "Original name");
  assert.equal(state.email, "original@example.com");
  assert.equal(state.notes, "Original notes");
  assert.equal(history.length, 1);
  await updateAdminResource("candidates", "test", { notes: null }, "admin");
  assert.equal(state.notes, null);
});

test("revoked invitation cannot write a membership after it was read", async (t) => {
  mock(t, prisma.workspaceInvitation, "findUnique", async () => ({ id: "invite", tokenHash: "test", workspaceId: "workspace", invitedEmail: "test@example.com", role: "HR_ADMIN", acceptedAt: null, expiresAt: new Date(Date.now() + 60000), workspace: { name: "Test" } }));
  let membershipWrites = 0;
  mock(t, prisma, "$transaction", async (fn: (tx: unknown) => Promise<unknown>) => fn({
    workspaceInvitation: { updateMany: async ({ where }: { where: Record<string, unknown> }) => {
      assert.equal(where.acceptedAt, null);
      assert.equal(where.role, "HR_ADMIN");
      assert.ok(where.expiresAt);
      return { count: 0 };
    } }, workspaceMember: { upsert: async () => { membershipWrites++; } },
  }));
  const result = await acceptWorkspaceInvitation({ rawToken: "test", userId: "user", userEmail: "test@example.com" });
  assert.equal(result.status, "invalid");
  assert.equal(membershipWrites, 0);
});

test("accepting an invitation does not overwrite an existing member's role", async (t) => {
  mock(t, prisma.workspaceInvitation, "findUnique", async () => ({ id: "invite", workspaceId: "workspace", invitedEmail: "test@example.com", role: "HR_ADMIN", acceptedAt: null, expiresAt: new Date(Date.now() + 60000), workspace: { name: "Test" } }));
  mock(t, prisma, "$transaction", async (fn: (tx: unknown) => Promise<unknown>) => fn({
    workspaceInvitation: { updateMany: async () => ({ count: 1 }) },
    workspaceMember: { upsert: async ({ update }: { update: unknown }) => {
      assert.deepEqual(update, {});
      return { workspaceId: "workspace", role: "HR" };
    } },
  }));
  assert.equal((await acceptWorkspaceInvitation({ rawToken: "test", userId: "user", userEmail: "test@example.com" })).status, "accepted");
});

test("candidate conflict does not write history and checks status and version", async (t) => {
  const expected = { id: "candidate", status: "NEW", updatedAt: new Date() };
  let historyWrites = 0;
  mock(t, prisma, "$transaction", async (fn: (tx: unknown) => Promise<unknown>) => fn({
    candidate: { updateMany: async ({ where }: { where: unknown }) => { assert.deepEqual(where, expected); return { count: 0 }; } },
    statusHistory: { create: async () => { historyWrites++; } },
  }));
  await assert.rejects(writeCandidate(expected, { status: "NO_HIRE" }, { changedBy: "hr", fromStatus: "NEW", toStatus: "NO_HIRE" }), /CANDIDATE_CONFLICT/);
  assert.equal(historyWrites, 0);
});

for (const rollback of [false, true]) {
  test(`workspace deletion ${rollback ? "restores files on transaction failure" : "removes private, legacy and archived files"}`, async (t) => {
    const id = `test-${randomUUID()}`;
    const roots = ["data/uploads", "public/uploads", "data/archive/cv-raw-text"];
    const directories = roots.map((root) => path.resolve(process.cwd(), root, id));
    t.after(async () => {
      for (const directory of directories) {
        assert.ok(directory.startsWith(process.cwd() + path.sep));
        await fs.rm(directory, { recursive: true, force: true });
      }
    });
    for (const directory of directories) {
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(path.join(directory, "synthetic.txt"), "Test content");
    }
    mock(t, prisma, "$transaction", async (fn: (tx: unknown) => Promise<unknown>) => {
      const result = await fn({ workspace: { delete: async () => ({ id }), updateMany: async () => ({ count: 1 }) } });
      if (rollback && result === undefined) throw new Error("COMMIT_FAILED");
      return result;
    });
    if (rollback) {
      await assert.rejects(deleteWorkspaceWithFiles(id), /COMMIT_FAILED/);
      for (const directory of directories) assert.equal(await fs.readFile(path.join(directory, "synthetic.txt"), "utf8"), "Test content");
    } else {
      assert.deepEqual(await deleteWorkspaceWithFiles(id), { success: true, cleanupPending: false });
      for (const directory of directories) await assert.rejects(fs.stat(directory), { code: "ENOENT" });
    }
  });
}

test("user deletion refuses dependent data and the last workspace admin", async (t) => {
  let relation = "candidates";
  let lastAdmin = false;
  let deletes = 0;
  mock(t, prisma, "$transaction", async (fn: (tx: unknown) => Promise<unknown>) => fn({
    user: {
      updateMany: async () => ({ count: 1 }),
      findUniqueOrThrow: async () => ({ role: "USER", _count: { [relation]: relation ? 1 : 0 } }),
      delete: async () => { deletes++; },
    }, workspaceMember: {
      findMany: async () => lastAdmin ? [{ workspaceId: "test" }] : [],
      count: async () => 1,
    },
  }));
  for (const value of ["ownedWorkspaces", "candidates", "uploadedFiles", "managerReviews", "statusChanges", "assignedTodos", "sentWorkspaceInvitations"]) {
    relation = value;
    await assert.rejects(deleteUserSafely("user", "actor"), /USER_HAS_DEPENDENCIES/);
  }
  assert.equal(deletes, 0);
  relation = "";
  lastAdmin = true;
  await assert.rejects(deleteUserSafely("user", "actor"), /LAST_HR_ADMIN/);
  lastAdmin = false;
  assert.deepEqual(await deleteUserSafely("user", "actor"), { success: true });
  assert.equal(deletes, 1);
});

test("member changes acquire the write lock before checking last HR admin", async (t) => {
  const order: string[] = [];
  let count = 1;
  let writes = 0;
  mock(t, prisma, "$transaction", async (fn: (tx: unknown) => Promise<unknown>) => fn({
    workspace: { updateMany: async () => { order.push("lock"); return { count: 1 }; } },
    workspaceMember: {
      findUnique: async () => { order.push("read"); return { id: "member", role: "HR_ADMIN" }; },
      count: async () => { order.push("count"); return count; },
      update: async () => { writes++; return { role: "HR" }; },
      delete: async () => { writes++; },
    },
  }));
  await assert.rejects(writeWorkspaceMember("workspace", "user", { id: "admin", role: "ADMIN" }, "HR"), /LAST_HR_ADMIN/);
  await assert.rejects(writeWorkspaceMember("workspace", "user", { id: "admin", role: "ADMIN" }), /LAST_HR_ADMIN/);
  assert.equal(writes, 0);
  assert.equal(order[0], "lock");
  count = 2;
  await writeWorkspaceMember("workspace", "user", { id: "admin", role: "ADMIN" }, "HR");
  assert.equal(writes, 1);
});

for (const exists of [true, false]) {
  test(`recovery ${exists ? "restores rolled-back workspace files" : "cleans committed deletion"} from durable journal`, async (t) => {
    const id = `test-recovery-${randomUUID()}`;
    const staging = path.join(workspaceCleanupRoot(), `${id}-${randomUUID()}`);
    const originals = workspaceFileRoots().map((root) => path.join(root, id));
    t.after(async () => {
      for (const target of [...originals, staging]) {
        assert.ok(target.startsWith(process.cwd() + path.sep));
        await fs.rm(target, { recursive: true, force: true });
      }
    });
    await fs.mkdir(path.join(staging, "0"), { recursive: true });
    await fs.writeFile(path.join(staging, "manifest.json"), JSON.stringify({ version: 1, workspaceId: id }));
    await fs.writeFile(path.join(staging, "0", "test.txt"), "recover me");
    mock(t, prisma, "$transaction", async (fn: (tx: unknown) => Promise<unknown>) => fn({ workspace: { updateMany: async () => ({ count: exists ? 1 : 0 }) } }));
    await recoverWorkspaceDeletion(staging);
    await recoverWorkspaceDeletion(staging);
    await assert.rejects(fs.stat(staging), { code: "ENOENT" });
    if (exists) assert.equal(await fs.readFile(path.join(originals[0], "test.txt"), "utf8"), "recover me");
    else await assert.rejects(fs.stat(originals[0]), { code: "ENOENT" });
  });
}
