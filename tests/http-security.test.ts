import assert from "node:assert/strict";
import { test } from "node:test";
import { loadEnvConfig } from "@next/env";
import { encode } from "next-auth/jwt";
import { prisma } from "../lib/prisma";
import { getActiveUser } from "../lib/active-user";
import { issueScanReceipt } from "../lib/scan-receipt";
import { deleteUploadedFile, saveUploadedFile } from "../lib/files";
import { writeCandidate } from "../lib/candidate-write";
import { deleteWorkspaceWithFiles } from "../lib/workspace-delete";
import { recoverWorkspaceDeletion, recoverWorkspaceDeletions, workspaceCleanupRoot } from "../lib/workspace-file-recovery";
import { writeWorkspaceMember } from "../lib/member-write";
import { spawn } from "node:child_process";
import { createCanvas } from "@napi-rs/canvas";
import { processEmailOutbox } from "../lib/email-outbox";
import fs from "node:fs/promises";
import path from "node:path";

test("authenticated CV APIs protect files, reuse scan output and roll back rejected uploads", { skip: !process.env.CV_TEST_HTTP_URL }, async (t) => {
  loadEnvConfig(process.cwd());
  const base = process.env.CV_TEST_HTTP_URL!;
  assert.match(base, /^http:\/\/localhost:\d+$/);
  assert.equal(process.env.EMAIL_OUTBOX_ENABLED, "false", "Disable the background sender in both the test process and local test server");
  const member = await prisma.workspaceMember.findFirst({ where: { role: { in: ["HR", "HR_ADMIN"] } }, select: { workspaceId: true, userId: true } });
  assert.ok(member, "Local test requires a seeded workspace with an HR member");
  const secret = process.env.NEXTAUTH_SECRET!;
  const cookie = async (sub: string, role: "USER" | "ADMIN" = "USER") => `next-auth.session-token=${await encode({ secret, token: { id: sub, sub, role, credentialVersion: (await getActiveUser(sub))?.credentialVersion } })}`;
  const headers = { cookie: await cookie(member.userId) };
  const outsider = await prisma.user.create({ data: { name: "Temporary test outsider", email: `test-outsider-${Date.now()}@example.com`, password: "unused-test-only", emailVerifiedAt: new Date() } });
  const outsiderHeaders = { cookie: await cookie(outsider.id) };
  const upload = `/uploads/${member.workspaceId}/test-not-present.pdf`;
  const created: Array<{ id: string; cvFileId: string | null }> = [];
  let temporaryWorkspaceId: string | undefined;
  const crashWorkspaces: string[] = [];
  const temporaryTodos: string[] = [];
  const temporaryUsers: string[] = [];
  t.after(async () => {
    await prisma.workspaceTodo.deleteMany({ where: { id: { in: temporaryTodos } } });
    for (const candidate of created) {
      const cv = candidate.cvFileId ? await prisma.cVFile.findUnique({ where: { id: candidate.cvFileId } }) : null;
      await prisma.candidate.delete({ where: { id: candidate.id } });
      if (cv) {
        await prisma.cVFile.delete({ where: { id: cv.id } });
        await deleteUploadedFile(cv.filePath);
      }
    }
    if (temporaryWorkspaceId && await prisma.workspace.findUnique({ where: { id: temporaryWorkspaceId } })) await deleteWorkspaceWithFiles(temporaryWorkspaceId);
    for (const id of crashWorkspaces) {
      const entries = await fs.readdir(workspaceCleanupRoot()).catch(() => [] as string[]);
      for (const name of entries.filter((entry) => entry.startsWith(id + "-"))) await recoverWorkspaceDeletion(path.join(workspaceCleanupRoot(), name));
      if (await prisma.workspace.findUnique({ where: { id } })) await deleteWorkspaceWithFiles(id);
    }
    await prisma.user.deleteMany({ where: { id: outsider.id } });
    await prisma.user.deleteMany({ where: { id: { in: temporaryUsers } } });
    await prisma.$disconnect();
  });
  await t.test("unauthenticated and nonmember requests cannot read files", async () => {
    assert.equal((await fetch(base + upload)).status, 401);
    assert.equal((await fetch(base + upload, { headers: outsiderHeaders })).status, 403);
    assert.equal((await fetch(base + upload, { headers })).status, 404);
  });
  await t.test("protected APIs return JSON 401 for anonymous and expired sessions, not redirects", async () => {
    const expired = `next-auth.session-token=${await encode({ secret, maxAge: -120, token: { id: member.userId, sub: member.userId, role: "USER", credentialVersion: (await getActiveUser(member.userId))?.credentialVersion } })}`;
    const paths = ["/api/candidates", "/api/workspaces", "/api/admin/monitor", "/api/admin/resources/users", "/api/gemini/models", "/api/preferences/candidates-table-columns", `/api/workspaces/${member.workspaceId}/todos`, `/api/workspaces/${member.workspaceId}/projects`];
    const sessions: HeadersInit[] = [{}, { cookie: expired }];
    for (const requestHeaders of sessions) {
      for (const endpoint of paths) {
        const response = await fetch(base + endpoint, { headers: requestHeaders, redirect: "manual" });
        assert.equal(response.status, 401, endpoint);
        assert.match(response.headers.get("content-type") ?? "", /application\/json/);
        assert.equal(response.headers.get("location"), null);
        assert.ok((await response.json()).error);
      }
    }
    const forbidden = await fetch(base + "/api/admin/monitor", { headers: outsiderHeaders, redirect: "manual" });
    assert.equal(forbidden.status, 403);
    assert.match(forbidden.headers.get("content-type") ?? "", /application\/json/);
    const page = await fetch(base + "/admin", { redirect: "manual" });
    assert.equal(page.status, 307);
  });
  await t.test("production scan endpoint can launch isolated PDF processing and issue a receipt", async () => {
    const command = "BT /F1 12 Tf 40 740 Td (Native CV text with engineering education experience projects and technical skills) Tj ET";
    const objects = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
      `<< /Length ${command.length} >>\nstream\n${command}\nendstream`,
    ];
    let pdf = "%PDF-1.4\n";
    const offsets = [0];
    objects.forEach((object, i) => { offsets.push(Buffer.byteLength(pdf)); pdf += `${i + 1} 0 obj\n${object}\nendobj\n`; });
    const xref = Buffer.byteLength(pdf);
    pdf += `xref\n0 ${offsets.length}\n0000000000 65535 f \n${offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
    const form = new FormData();
    form.set("file", new Blob([pdf], { type: "application/pdf" }), "synthetic.pdf");
    const response = await fetch(base + "/api/scan", { method: "POST", headers, body: form });
    assert.equal(response.status, 200, await response.clone().text());
    const result = await response.json();
    assert.match(result.rawText, /Native CV text/);
    assert.ok(result.scanReceipt);
  });
  const buffer = Buffer.from("Synthetic file that cannot be decoded as a PDF");
  const transcript = "Verified AI transcript for regression testing";
  const receipt = issueScanReceipt(member.userId, buffer, transcript);
  const body = (projectId?: string) => {
    const form = new FormData();
    form.set("workspaceId", member.workspaceId);
    form.set("hrId", member.userId);
    form.set("file", new Blob([buffer], { type: "application/pdf" }), "test-security.pdf");
    form.set("fullName", "Security regression test");
    form.set("scanReceipt", receipt);
    if (projectId) form.set("projectId", projectId);
    return form;
  };
  await t.test("invalid project does not leave orphan CVFile rows", async () => {
    const before = await prisma.cVFile.count({ where: { workspaceId: member.workspaceId } });
    const response = await fetch(base + "/api/candidates", { method: "POST", headers, body: body("missing-project") });
    assert.equal(response.status, 400);
    assert.equal(await prisma.cVFile.count({ where: { workspaceId: member.workspaceId } }), before);
  });
  await t.test("invalid experience is rejected before creating CVFile or writing files", async () => {
    const directory = path.join(process.cwd(), "data", "uploads", member.workspaceId);
    const list = async () => (await fs.readdir(directory).catch(() => [] as string[])).sort();
    const beforeFiles = await list();
    const before = await prisma.cVFile.count({ where: { workspaceId: member.workspaceId } });
    const invalid = body();
    invalid.set("yearsOfExperience", "1e100");
    const response = await fetch(base + "/api/candidates", { method: "POST", headers, body: invalid });
    assert.equal(response.status, 400);
    assert.equal(await prisma.cVFile.count({ where: { workspaceId: member.workspaceId } }), before);
    assert.deepEqual(await list(), beforeFiles);
  });
  await t.test("candidate create requires CV and validates experience; PATCH uses the same bounds", async () => {
    const missing = body();
    missing.delete("file");
    assert.equal((await fetch(base + "/api/candidates", { method: "POST", headers, body: missing })).status, 400);
    for (const value of ["-5", "1.5", "81", "bad-number"]) {
      const invalid = body();
      invalid.set("yearsOfExperience", value);
      assert.equal((await fetch(base + "/api/candidates", { method: "POST", headers, body: invalid })).status, 400);
    }
    const valid = body();
    valid.set("yearsOfExperience", "0");
    const response = await fetch(base + "/api/candidates", { method: "POST", headers, body: valid });
    assert.equal(response.status, 201);
    const candidate = await response.json();
    created.push(candidate);
    assert.equal(candidate.yearsOfExperience, 0);
    const patch = await fetch(base + `/api/candidates/${candidate.id}`, { method: "PATCH", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ yearsOfExperience: -5 }) });
    assert.equal(patch.status, 400);
  });
  await t.test("todo POST and PATCH reject invalid months and dates", async () => {
    const url = base + `/api/workspaces/${member.workspaceId}/todos`;
    const jsonHeaders = { ...headers, "Content-Type": "application/json" };
    const data = { title: "Synthetic date validation", assignedToId: member.userId, workMonth: "2026-01", workWeek: 1 };
    for (const month of ["2026-00", "2026-13", "2026-99"]) assert.equal((await fetch(url, { method: "POST", headers: jsonHeaders, body: JSON.stringify({ ...data, workMonth: month }) })).status, 400);
    const response = await fetch(url, { method: "POST", headers: jsonHeaders, body: JSON.stringify(data) });
    assert.equal(response.status, 201);
    const todo = await response.json();
    temporaryTodos.push(todo.id);
    for (const patch of [{ workMonth: "2026-99" }, { workDate: "2026-02-29" }]) assert.equal((await fetch(url + `/${todo.id}`, { method: "PATCH", headers: jsonHeaders, body: JSON.stringify(patch) })).status, 400);
    assert.equal((await prisma.workspaceTodo.findUniqueOrThrow({ where: { id: todo.id } })).workMonth, "2026-01");
  });
  await t.test("uploaded raster CVs are served with browser-viewable image MIME types", async () => {
    const canvas = createCanvas(2, 2);
    const images = [
      { extension: "png", mime: "image/png", data: canvas.toBuffer("image/png") },
      { extension: "jpg", mime: "image/jpeg", data: canvas.toBuffer("image/jpeg") },
      { extension: "webp", mime: "image/webp", data: canvas.toBuffer("image/webp") },
    ];
    for (const image of images) {
      const file = await saveUploadedFile(member.workspaceId, `synthetic.${image.extension}`, image.data);
      try {
        const response = await fetch(base + file, { headers });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("content-type"), image.mime);
        assert.equal(response.headers.get("x-content-type-options"), "nosniff");
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), image.data);
      } finally { await deleteUploadedFile(file); }
    }
  });
  await t.test("legacy public file still requires workspace access", async () => {
    const name = `security-test-${Date.now()}.txt`;
    const legacy = path.join(process.cwd(), "public", "uploads", member.workspaceId, name);
    await fs.mkdir(path.dirname(legacy), { recursive: true });
    await fs.writeFile(legacy, "Legacy test CV");
    try {
      const url = `${base}/uploads/${member.workspaceId}/${name}`;
      assert.equal((await fetch(url)).status, 401);
      assert.equal((await fetch(url, { headers: outsiderHeaders })).status, 403);
      const response = await fetch(url, { headers });
      assert.equal(response.status, 200);
      assert.equal(await response.text(), "Legacy test CV");
    } finally { await fs.unlink(legacy); }
  });
  await t.test("valid receipt saves original scan transcript without reparsing PDF", async () => {
    const response = await fetch(base + "/api/candidates", { method: "POST", headers, body: body() });
    assert.equal(response.status, 201, await response.clone().text());
    const candidate = await response.json();
    created.push(candidate);
    const cv = await prisma.cVFile.findUniqueOrThrow({ where: { id: candidate.cvFileId } });
    assert.equal(cv.rawText, transcript);
    assert.equal((await fetch(base + cv.filePath)).status, 401);
    assert.equal((await fetch(base + cv.filePath, { headers: outsiderHeaders })).status, 403);
    const download = await fetch(base + cv.filePath, { headers });
    assert.equal(download.status, 200);
    assert.equal(await download.text(), buffer.toString());
    const detail = await fetch(base + `/api/candidates/${candidate.id}`, { headers });
    assert.equal(detail.status, 200);
    const data = await detail.json();
    const forbidden = new Set(["password", "emailVerificationTokenHash", "emailVerificationTokenExpiresAt"]);
    function check(value: unknown) {
      if (!value || typeof value !== "object") return;
      for (const [key, child] of Object.entries(value)) {
        assert.equal(forbidden.has(key), false, `Sensitive key leaked: ${key}`);
        check(child);
      }
    }
    check(data);
    for (const endpoint of [`/api/candidates?workspaceId=${member.workspaceId}`, `/api/workspaces/${member.workspaceId}`]) {
      const response = await fetch(base + endpoint, { headers });
      assert.equal(response.status, 200);
      check(await response.json());
    }
  });
  await t.test("manager interview data persists, stale writes conflict and history failures roll back", async () => {
    await prisma.workspaceMember.create({ data: { workspaceId: member.workspaceId, userId: outsider.id, role: "MANAGER" } });
    const original = await prisma.candidate.create({ data: { workspaceId: member.workspaceId, hrId: member.userId, fullName: "Workflow test candidate", email: `workflow-${Date.now()}@example.com`, status: "NEW" } });
    created.push(original);
    const response = await fetch(base + `/api/candidates/${original.id}`, { method: "PATCH", headers: { ...outsiderHeaders, "Content-Type": "application/json" }, body: JSON.stringify({ status: "INTERVIEW", interviewDate: "2026-12-01T09:00", interviewerName: "Test interviewer" }) });
    assert.equal(response.status, 200, await response.clone().text());
    const saved = await prisma.candidate.findUniqueOrThrow({ where: { id: original.id } });
    assert.equal(saved.interviewDate, "2026-12-01T09:00");
    assert.equal(saved.interviewerName, "Test interviewer");
    const history = await prisma.statusHistory.findFirstOrThrow({ where: { candidateId: original.id } });
    assert.match(history.note ?? "", /Test interviewer/);
    await assert.rejects(writeCandidate(original, { notes: "Stale write" }), /CANDIDATE_CONFLICT/);
    const beforeCount = await prisma.statusHistory.count({ where: { candidateId: original.id } });
    await assert.rejects(writeCandidate(saved, { notes: "Must roll back" }, { fromStatus: "INTERVIEW", toStatus: "INTERVIEW", changedBy: "test-missing-user" }));
    assert.equal((await prisma.candidate.findUniqueOrThrow({ where: { id: original.id } })).notes, saved.notes);
    assert.equal(await prisma.statusHistory.count({ where: { candidateId: original.id } }), beforeCount);
    const admin = await prisma.user.findFirstOrThrow({ where: { role: "ADMIN" } });
    const adminResponse = await fetch(base + `/api/admin/resources/candidates/${original.id}`, {
      method: "PATCH", headers: { cookie: await cookie(admin.id, "ADMIN"), "Content-Type": "application/json" }, body: JSON.stringify({ notes: "Admin changed notes only" }),
    });
    assert.equal(adminResponse.status, 200, await adminResponse.clone().text());
    const afterAdmin = await prisma.candidate.findUniqueOrThrow({ where: { id: original.id } });
    assert.equal(afterAdmin.fullName, original.fullName);
    assert.equal(afterAdmin.email, original.email);
    assert.equal(afterAdmin.notes, "Admin changed notes only");
    const deleteUser = await fetch(base + `/api/admin/resources/users/${outsider.id}`, { method: "DELETE", headers: { cookie: await cookie(admin.id, "ADMIN") } });
    assert.equal(deleteUser.status, 409);
    assert.ok(await prisma.user.findUnique({ where: { id: outsider.id } }));
    assert.ok(await prisma.candidate.findUnique({ where: { id: original.id } }));
  });
  await t.test("deleting a temporary workspace removes actual private and legacy CV files", async () => {
    const workspace = await prisma.workspace.create({ data: { name: "Temporary deletion regression", ownerId: outsider.id, members: { create: { userId: outsider.id, role: "HR_ADMIN" } } } });
    temporaryWorkspaceId = workspace.id;
    const filePath = await saveUploadedFile(workspace.id, "test.txt", Buffer.from("Temporary CV"));
    await prisma.cVFile.create({ data: { workspaceId: workspace.id, uploadedBy: outsider.id, fileName: "test.txt", filePath, fileSize: 12, rawText: "Temporary CV" } });
    const legacyDir = path.join(process.cwd(), "public", "uploads", workspace.id);
    await fs.mkdir(legacyDir, { recursive: true });
    await fs.writeFile(path.join(legacyDir, "test.txt"), "Temporary legacy CV");
    const response = await fetch(base + `/api/workspaces/${workspace.id}`, { method: "DELETE", headers: outsiderHeaders });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(await prisma.workspace.findUnique({ where: { id: workspace.id } }), null);
    assert.equal(await prisma.cVFile.count({ where: { workspaceId: workspace.id } }), 0);
    await assert.rejects(fs.stat(legacyDir), { code: "ENOENT" });
    await assert.rejects(fs.stat(path.join(process.cwd(), "data", "uploads", workspace.id)), { code: "ENOENT" });
  });
  await t.test("proxy rejects stale admin role and deleted users lose their session", async () => {
    const beforePasswordChange = { cookie: await cookie(outsider.id) };
    await prisma.user.update({ where: { id: outsider.id }, data: { password: "replacement-hash-test-only" } });
    assert.equal((await fetch(base + upload, { headers: beforePasswordChange, redirect: "manual" })).status, 401);
    const staleHeaders = { cookie: await cookie(outsider.id, "ADMIN") };
    const response = await fetch(base + "/admin", { headers: staleHeaders, redirect: "manual" });
    assert.equal(response.status, 307);
    assert.match(response.headers.get("location") ?? "", /\/workspaces$/);
    await prisma.user.delete({ where: { id: outsider.id } });
    const session = await fetch(base + "/api/auth/session", { headers: staleHeaders });
    assert.equal(session.status, 200);
    assert.equal((await session.json()).user, undefined);
    assert.equal((await fetch(base + upload, { headers: staleHeaders, redirect: "manual" })).status, 401);
  });
  await t.test("concurrent system-admin demotions preserve an admin and revoke stale actors", async () => {
    const admins = await Promise.all(["a", "b"].map((key) => prisma.user.create({ data: { name: "Temporary system admin", email: `test-admin-${key}-${Date.now()}@example.com`, role: "ADMIN", password: "unused-test-hash", emailVerifiedAt: new Date() } })));
    temporaryUsers.push(...admins.map((user) => user.id));
    const cookies = await Promise.all(admins.map((user) => cookie(user.id, "ADMIN")));
    const responses = await Promise.all([
      fetch(base + `/api/admin/resources/users/${admins[0].id}`, { method: "PATCH", headers: { cookie: cookies[1], "Content-Type": "application/json" }, body: JSON.stringify({ role: "USER" }) }),
      fetch(base + `/api/admin/resources/users/${admins[1].id}`, { method: "PATCH", headers: { cookie: cookies[0], "Content-Type": "application/json" }, body: JSON.stringify({ role: "USER" }) }),
    ]);
    assert.equal(responses.filter((response) => response.status === 200).length, 1);
    assert.ok(responses.every((response) => [200, 403, 409].includes(response.status)));
    assert.equal(await prisma.user.count({ where: { id: { in: admins.map((user) => user.id) }, role: "ADMIN" } }), 1);
  });
  await t.test("Offer outbox survives provider failure and is retried by a fresh process", async () => {
    const manager = await prisma.user.create({ data: { name: "Temporary outbox manager", email: `test-outbox-${Date.now()}@example.com`, password: "unused-test-hash", emailVerifiedAt: new Date() } });
    temporaryUsers.push(manager.id);
    await prisma.workspaceMember.create({ data: { workspaceId: member.workspaceId, userId: manager.id, role: "MANAGER" } });
    const candidate = await prisma.candidate.create({ data: { workspaceId: member.workspaceId, hrId: member.userId, fullName: "Synthetic outbox candidate", status: "INTERVIEW" } });
    created.push(candidate);
    await assert.rejects(writeCandidate(candidate, { status: "OFFER" }, { fromStatus: "INTERVIEW", toStatus: "OFFER", changedBy: "test-missing-user" }));
    assert.equal((await prisma.candidate.findUniqueOrThrow({ where: { id: candidate.id } })).status, "INTERVIEW");
    assert.equal(await prisma.emailOutbox.count({ where: { candidateId: candidate.id } }), 0);
    const response = await fetch(base + `/api/candidates/${candidate.id}`, { method: "PATCH", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ status: "OFFER" }) });
    assert.equal(response.status, 200, await response.clone().text());
    const job = await prisma.emailOutbox.findFirstOrThrow({ where: { candidateId: candidate.id, recipientUserId: manager.id } });
    const count = await prisma.emailOutbox.count({ where: { candidateId: candidate.id } });
    assert.ok(count > 0);
    const repeat = await fetch(base + `/api/candidates/${candidate.id}`, { method: "PATCH", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ status: "OFFER" }) });
    assert.equal(repeat.status, 200);
    assert.equal(await prisma.emailOutbox.count({ where: { candidateId: candidate.id } }), count);
    const originalFetch = globalThis.fetch;
    const originalEnv = { EMAIL_PROVIDER: process.env.EMAIL_PROVIDER, EMAIL_FROM: process.env.EMAIL_FROM, BREVO_API_KEY: process.env.BREVO_API_KEY };
    try {
      Object.assign(process.env, { EMAIL_PROVIDER: "brevo", EMAIL_FROM: "test@example.com", BREVO_API_KEY: "synthetic-test-key" });
      globalThis.fetch = async () => new Response("synthetic provider failure", { status: 503 });
      assert.equal((await processEmailOutbox([job.id])).sent, 0);
    } finally {
      globalThis.fetch = originalFetch;
      for (const [key, value] of Object.entries(originalEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    }
    const pending = await prisma.emailOutbox.findUniqueOrThrow({ where: { id: job.id } });
    assert.equal(pending.status, "PENDING");
    assert.equal(pending.attempts, 1);
    await prisma.emailOutbox.update({ where: { id: job.id }, data: { nextAttemptAt: new Date(0) } });
    const exit = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", "tsx", path.join(process.cwd(), "tests/outbox-retry-child.cjs"), job.id], { windowsHide: true, stdio: "inherit" });
      child.on("error", reject); child.on("exit", resolve);
    });
    assert.equal(exit, 0);
    const sent = await prisma.emailOutbox.findUniqueOrThrow({ where: { id: job.id } });
    assert.equal(sent.status, "SENT");
    assert.equal(sent.attempts, 2);
    const current = await prisma.candidate.findUniqueOrThrow({ where: { id: candidate.id } });
    await writeCandidate(current, { status: "HIRE" });
    assert.equal(await prisma.emailOutbox.count({ where: { candidateId: candidate.id, status: "PENDING" } }), 0);
  });
  await t.test("concurrent HR admin demotions cannot remove every admin", async () => {
    const admin = await prisma.user.findFirstOrThrow({ where: { role: "ADMIN" } });
    const second = await prisma.user.create({ data: { name: "Temporary HR Admin", email: `test-role-${Date.now()}@example.com`, password: "test-only-unused", emailVerifiedAt: new Date() } });
    const ws = await prisma.workspace.create({ data: { name: "Temporary concurrent-role test", ownerId: admin.id, members: { create: [{ userId: second.id, role: "HR_ADMIN" }, { userId: admin.id, role: "HR_ADMIN" }] } } });
    try {
      const results = await Promise.allSettled([
        writeWorkspaceMember(ws.id, second.id, { id: admin.id, role: "ADMIN" }, "HR"),
        writeWorkspaceMember(ws.id, admin.id, { id: admin.id, role: "ADMIN" }, "HR"),
      ]);
      assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
      assert.equal(await prisma.workspaceMember.count({ where: { workspaceId: ws.id, role: "HR_ADMIN" } }), 1);
    } finally {
      await deleteWorkspaceWithFiles(ws.id);
      await prisma.user.delete({ where: { id: second.id } });
    }
  });
  for (const phase of ["before-commit", "after-commit"]) {
    await t.test(`process crash ${phase} is recovered from persisted intent`, async () => {
      const admin = await prisma.user.findFirstOrThrow({ where: { role: "ADMIN" } });
      const id = `test-crash-${phase}-${Date.now()}`;
      await prisma.workspace.create({ data: { id, name: "Temporary crash test", ownerId: admin.id } });
      crashWorkspaces.push(id);
      const filePath = await saveUploadedFile(id, "synthetic.txt", Buffer.from("Crash recovery test"));
      const file = path.join(process.cwd(), "data", filePath);
      const exit = await new Promise<number | null>((resolve, reject) => {
        const child = spawn(process.execPath, ["--import", "tsx", path.join(process.cwd(), "tests/recovery-crash-child.cjs"), id, phase], { windowsHide: true, stdio: "inherit" });
        child.on("error", reject);
        child.on("exit", resolve);
      });
      assert.equal(exit, phase === "before-commit" ? 73 : 74);
      const entries = await fs.readdir(workspaceCleanupRoot());
      const entry = entries.find((name) => name.startsWith(id + "-"));
      assert.ok(entry);
      await recoverWorkspaceDeletions();
      if (phase === "before-commit") {
        assert.ok(await prisma.workspace.findUnique({ where: { id } }));
        assert.equal(await fs.readFile(file, "utf8"), "Crash recovery test");
      } else {
        assert.equal(await prisma.workspace.findUnique({ where: { id } }), null);
        await assert.rejects(fs.stat(file), { code: "ENOENT" });
      }
      await assert.rejects(fs.stat(path.join(workspaceCleanupRoot(), entry)), { code: "ENOENT" });
    });
  }
});
