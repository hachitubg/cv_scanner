import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { publicUserSelect } from "@/lib/public-user";
import { normalizeCandidateStatus } from "@/lib/utils";

export function isCandidateConflict(error: unknown) {
  return error instanceof Error && (error.message === "CANDIDATE_CONFLICT" ||
    ("code" in error && ["P2034", "P2025"].includes(String(error.code))));
}

export async function writeCandidate(
  expected: { id: string; status: string; updatedAt: Date },
  data: Prisma.CandidateUncheckedUpdateManyInput,
  history?: Prisma.StatusHistoryUncheckedCreateWithoutCandidateInput,
) {
  return prisma.$transaction(async (tx) => {
    const updated = await tx.candidate.updateMany({
      where: { id: expected.id, status: expected.status, updatedAt: expected.updatedAt },
      data: { ...data, updatedAt: new Date(Math.max(Date.now(), expected.updatedAt.getTime() + 1)) },
    });
    if (!updated.count) throw new Error("CANDIDATE_CONFLICT");
    if (history) await tx.statusHistory.create({ data: { ...history, candidateId: expected.id } });
    const candidate = await tx.candidate.findUniqueOrThrow({ where: { id: expected.id },
      include: { workspace: true, hr: { select: publicUserSelect }, project: true } });
    if (normalizeCandidateStatus(expected.status) === "OFFER" && normalizeCandidateStatus(candidate.status) !== "OFFER") {
      await tx.emailOutbox.updateMany({ where: { candidateId: candidate.id, status: { in: ["PENDING", "SENDING"] } }, data: { status: "CANCELLED", leaseToken: null, leaseUntil: null } });
    }
    if (normalizeCandidateStatus(expected.status) !== "OFFER" && normalizeCandidateStatus(candidate.status) === "OFFER") {
      const managers = await tx.workspaceMember.findMany({ where: { workspaceId: candidate.workspaceId, role: "MANAGER" }, select: { userId: true } });
      for (const manager of managers) {
        await tx.emailOutbox.create({ data: {
          eventKey: `offer:${candidate.id}:${candidate.updatedAt.getTime()}:${manager.userId}`,
          candidateId: candidate.id, recipientUserId: manager.userId,
        } });
      }
    }
    return candidate;
  });
}
