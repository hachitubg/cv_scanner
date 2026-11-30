import fs from "node:fs/promises";
import path from "node:path";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";

const gzipAsync = promisify(gzip);

function slugifyFileName(fileName: string) {
  return fileName.replace(/[^a-zA-Z0-9._-]/g, "-").replace(/-+/g, "-").toLowerCase();
}

export async function saveUploadedFile(workspaceId: string, fileName: string, buffer: Buffer) {
  const safeFileName = slugifyFileName(fileName);
  const timestamp = `${Date.now()}-${randomUUID()}`;
  const directory = path.join(process.cwd(), "data", "uploads", safePathSegment(workspaceId));
  const absolutePath = path.join(directory, `${timestamp}-${safeFileName}`);

  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(absolutePath, buffer);

  return `/uploads/${workspaceId}/${timestamp}-${safeFileName}`;
}

export async function deleteUploadedFile(filePath?: string | null) {
  if (!filePath) return false;

  const normalized = filePath.replace(/^\/+/, "");
  if (!/^uploads\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9._-]+$/.test(normalized)) throw new Error("INVALID_UPLOAD_PATH");
  let absolutePath = path.join(process.cwd(), "data", normalized);
  try { await fs.stat(absolutePath); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    absolutePath = path.join(process.cwd(), "public", normalized);
  }

  try {
    await fs.unlink(absolutePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    return false;
  }
}

function safePathSegment(value: string) {
  return value.replace(/[^a-zA-Z0-9_-]/g, "-");
}

export async function archiveRawTextFile(workspaceId: string, cvFileId: string, rawText: string) {
  const safeWorkspaceId = safePathSegment(workspaceId);
  const safeCvFileId = safePathSegment(cvFileId);
  const relativePath = path.join("data", "archive", "cv-raw-text", safeWorkspaceId, `${safeCvFileId}.txt.gz`);
  const absolutePath = path.join(process.cwd(), relativePath);
  const compressed = await gzipAsync(Buffer.from(rawText, "utf8"), { level: 9 });

  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  await fs.writeFile(absolutePath, compressed);

  return relativePath.replace(/\\/g, "/");
}

export async function getPathSize(targetPath: string): Promise<number> {
  try {
    const stats = await fs.stat(targetPath);
    if (stats.isFile()) return stats.size;

    if (!stats.isDirectory()) return 0;

    const entries = await fs.readdir(targetPath, { withFileTypes: true });
    const sizes = await Promise.all(
      entries.map((entry) => getPathSize(path.join(targetPath, entry.name))),
    );
    return sizes.reduce((sum, size) => sum + size, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return 0;
    }
    throw error;
  }
}
