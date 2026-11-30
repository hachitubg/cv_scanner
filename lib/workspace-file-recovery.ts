import fs from "node:fs/promises";
import path from "node:path";
import { prisma } from "@/lib/prisma";

export const workspaceFileRoots = () => [
  path.resolve(process.cwd(), "public", "uploads"),
  path.resolve(process.cwd(), "data", "uploads"),
  path.resolve(process.cwd(), "data", "archive", "cv-raw-text"),
];
export const workspaceCleanupRoot = () => path.resolve(process.cwd(), "data", "deleted-workspaces");

export async function recoverWorkspaceDeletion(staging: string) {
  const root = workspaceCleanupRoot();
  if (path.dirname(path.resolve(staging)) !== root) throw new Error("INVALID_CLEANUP_PATH");
  let manifest: { version: number; workspaceId: string };
  try { manifest = JSON.parse(await fs.readFile(path.join(staging, "manifest.json"), "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  const id = manifest.workspaceId;
  if (manifest.version !== 1 || !/^[a-zA-Z0-9_-]+$/.test(id) || !path.basename(staging).startsWith(`${id}-`)) throw new Error("INVALID_CLEANUP_MANIFEST");
  await prisma.$transaction(async (tx) => {
    // Wait for any active deletion to commit/roll back before deciding recovery.
    const exists = await tx.workspace.updateMany({ where: { id }, data: { id } });
    if (exists.count) {
      for (const [index, fileRoot] of workspaceFileRoots().entries()) {
        const staged = path.join(staging, String(index));
        const original = path.join(fileRoot, id);
        try { await fs.stat(staged); } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
        await fs.mkdir(fileRoot, { recursive: true });
        try { await fs.rename(staged, original); } catch (error) {
          if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
          await fs.cp(staged, original, { recursive: true });
          await fs.rm(staged, { recursive: true });
        }
      }
    }
    await fs.rm(staging, { recursive: true, force: true });
  });
}

export async function recoverWorkspaceDeletions() {
  let entries;
  try { entries = await fs.readdir(workspaceCleanupRoot(), { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try { await recoverWorkspaceDeletion(path.join(workspaceCleanupRoot(), entry.name)); }
    catch (error) { console.error(`Workspace file recovery failed: ${entry.name}`, error); }
  }
}
