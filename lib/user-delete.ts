import { prisma } from "@/lib/prisma";

export async function deleteUserSafely(id: string, actorId: string) {
  if (id === actorId) throw new Error("CANNOT_DELETE_SELF");
  return prisma.$transaction(async (tx) => {
    const lock = await tx.user.updateMany({ where: { id }, data: { id } });
    if (!lock.count) throw new Error("NOT_FOUND");
    const user = await tx.user.findUniqueOrThrow({ where: { id }, select: { role: true, _count: { select: {
      ownedWorkspaces: true, candidates: true, uploadedFiles: true, managerReviews: true,
      statusChanges: true, assignedTodos: true, sentWorkspaceInvitations: true,
    } } } });
    if (user.role === "ADMIN" && await tx.user.count({ where: { role: "ADMIN" } }) <= 1) throw new Error("LAST_ADMIN");
    if (Object.values(user._count).some((count) => count > 0)) throw new Error("USER_HAS_DEPENDENCIES");
    const memberships = await tx.workspaceMember.findMany({ where: { userId: id, role: "HR_ADMIN" } });
    for (const member of memberships) {
      if (await tx.workspaceMember.count({ where: { workspaceId: member.workspaceId, role: "HR_ADMIN" } }) <= 1) throw new Error("LAST_HR_ADMIN");
    }
    await tx.user.delete({ where: { id } });
    return { success: true };
  });
}
