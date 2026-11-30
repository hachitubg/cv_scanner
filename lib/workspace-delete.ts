import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { workspaceFileRoots, recoverWorkspaceDeletion } from "@/lib/workspace-file-recovery";

export async function deleteWorkspaceWithFiles(workspaceId: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(workspaceId)) throw new Error("INVALID_WORKSPACE_ID");
  const cleanupRoot = path.resolve(process.cwd(), "data", "deleted-workspaces");
  const staging = path.resolve(cleanupRoot, `${workspaceId}-${randomUUID()}`);
  if (!staging.startsWith(cleanupRoot + path.sep)) throw new Error("INVALID_CLEANUP_PATH");
  try {
    await prisma.$transaction(async (tx) => {
      // Hold the database write lock while moving this workspace's files.
      await tx.workspace.delete({ where: { id: workspaceId } });
      await fs.mkdir(staging, { recursive: true });
      // Persist recovery intent before the first rename, while holding the DB lock.
      const journal = await fs.open(path.join(staging, "manifest.json"), "wx");
      try {
        await journal.writeFile(JSON.stringify({ version: 1, workspaceId }));
        await journal.sync();
      } finally { await journal.close(); }
      const roots = workspaceFileRoots();
      for (const [index, root] of roots.entries()) {
        const original = path.join(root, workspaceId);
        const staged = path.join(staging, String(index));
        await fs.mkdir(staging, { recursive: true });
        try {
          await fs.rename(original, staged);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
    });
  } catch (error) {
    await recoverWorkspaceDeletion(staging);
    throw error;
  }
  try {
    await fs.rm(staging, { recursive: true, force: true });
    return { success: true, cleanupPending: false };
  } catch (error) {
    // Keep the named staging directory for an explicit, retryable cleanup.
    console.error(`Workspace ${workspaceId} deleted; file cleanup pending in ${staging}`, error);
    return { success: true, cleanupPending: true };
  }
}
