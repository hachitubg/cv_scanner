import { prisma } from "@/lib/prisma";
import { publicUserSelect } from "@/lib/public-user";
import type { RoleType, WorkspaceRoleType } from "@/types";

export async function writeWorkspaceMember(workspaceId: string, userId: string, actor: { id: string; role: RoleType }, role?: WorkspaceRoleType) {
  return prisma.$transaction(async (tx) => {
    // Acquire SQLite's write lock before checking permissions and the last admin.
    const locked = await tx.workspace.updateMany({ where: { id: workspaceId }, data: { id: workspaceId } });
    if (!locked.count) throw new Error("NOT_FOUND");
    if (actor.role !== "ADMIN") {
      const membership = await tx.workspaceMember.findUnique({ where: { workspaceId_userId: { workspaceId, userId: actor.id } } });
      if (membership?.role !== "HR_ADMIN") throw new Error("FORBIDDEN");
    }
    const target = await tx.workspaceMember.findUnique({ where: { workspaceId_userId: { workspaceId, userId } } });
    if (!target) throw new Error("NOT_FOUND");
    if (target.role === "HR_ADMIN" && role !== "HR_ADMIN" && await tx.workspaceMember.count({ where: { workspaceId, role: "HR_ADMIN" } }) <= 1) throw new Error("LAST_HR_ADMIN");
    if (!role) {
      await tx.workspaceMember.delete({ where: { id: target.id } });
      return { success: true };
    }
    return tx.workspaceMember.update({ where: { id: target.id }, data: { role }, include: { user: { select: publicUserSelect } } });
  });
}

export function memberWriteError(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  if (message === "LAST_HR_ADMIN") return { status: 400, error: "Workspace phải còn ít nhất 1 HR Admin." };
  if (message === "NOT_FOUND") return { status: 404, error: "Không tìm thấy workspace hoặc thành viên." };
  if (message === "FORBIDDEN") return { status: 403, error: "Bạn không có quyền quản lý thành viên." };
  if (error && typeof error === "object" && "code" in error && ["P2034", "P1008", "P2028"].includes(String(error.code))) return { status: 409, error: "Thành viên đang được cập nhật. Vui lòng tải lại và thử lại." };
  return null;
}
