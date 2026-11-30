import { stat, readFile } from "node:fs/promises";
import path from "node:path";
import { auth } from "@/lib/auth";
import { requireWorkspaceAccess } from "@/lib/permissions";

const contentTypes: Record<string, string> = {
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".txt": "text/plain; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".gif": "image/gif",
};

function getContentType(filePath: string) {
  return contentTypes[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

export async function GET(
  _: Request,
  { params }: { params: Promise<{ path: string[] }> },
) {
  const { path: fileSegments } = await params;
  const session = await auth();
  if (!session?.user) return new Response("Unauthorized", { status: 401 });
  if (fileSegments.length !== 2 || fileSegments.some((segment) => !/^[a-zA-Z0-9._-]+$/.test(segment) || segment === "..")) {
    return new Response("Not found", { status: 404 });
  }
  try {
    await requireWorkspaceAccess(fileSegments[0], session.user.id, session.user.role);
  } catch {
    return new Response("Forbidden", { status: 403 });
  }
  const uploadsRoot = path.resolve(process.cwd(), "data", "uploads");
  const filePath = path.resolve(uploadsRoot, ...fileSegments);

  if (!filePath.startsWith(`${uploadsRoot}${path.sep}`)) {
    return new Response("Not found", { status: 404 });
  }

  try {
    let resolvedPath = filePath;
    try { await stat(resolvedPath); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      resolvedPath = path.resolve(process.cwd(), "public", "uploads", ...fileSegments);
    }
    const fileStat = await stat(resolvedPath);
    if (!fileStat.isFile()) {
      return new Response("Not found", { status: 404 });
    }

    const fileBuffer = await readFile(resolvedPath);
    return new Response(fileBuffer, {
      headers: {
        "Content-Type": getContentType(filePath),
        "Content-Length": String(fileStat.size),
        "Cache-Control": "private, max-age=0, must-revalidate",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return new Response("Not found", { status: 404 });
    }
    throw error;
  }
}
