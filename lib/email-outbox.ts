import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { getPublicAppUrl, sendOfferApprovalNotifications } from "@/lib/email";
import { normalizeCandidateStatus } from "@/lib/utils";

const eligible = () => ({ OR: [
  { status: "PENDING", nextAttemptAt: { lte: new Date() } },
  { status: "SENDING", leaseUntil: { lt: new Date() } },
] });

export async function processEmailOutbox(ids?: string[]) {
  const jobs = await prisma.emailOutbox.findMany({ where: { ...eligible(), ...(ids ? { id: { in: ids } } : {}) }, orderBy: { createdAt: "asc" }, take: 10 });
  let sent = 0;
  for (const job of jobs) {
    const leaseToken = randomUUID();
    const claimed = await prisma.emailOutbox.updateMany({
      where: { id: job.id, ...eligible() },
      data: { status: "SENDING", leaseToken, leaseUntil: new Date(Date.now() + 60_000), attempts: { increment: 1 } },
    });
    if (!claimed.count) continue;
    const owned = { id: job.id, status: "SENDING", leaseToken };
    try {
      const candidate = await prisma.candidate.findUnique({ where: { id: job.candidateId }, include: { workspace: true } });
      const manager = candidate ? await prisma.workspaceMember.findUnique({ where: { workspaceId_userId: { workspaceId: candidate.workspaceId, userId: job.recipientUserId } }, include: { user: { select: { name: true, email: true, emailVerifiedAt: true } } } }) : null;
      if (!candidate || normalizeCandidateStatus(candidate.status) !== "OFFER" || manager?.role !== "MANAGER" || !manager.user.emailVerifiedAt) {
        await prisma.emailOutbox.updateMany({ where: owned, data: { status: "CANCELLED", leaseToken: null, leaseUntil: null } });
        continue;
      }
      const result = await sendOfferApprovalNotifications({
        recipients: [manager.user], workspaceName: candidate.workspace.name,
        candidateName: candidate.fullName || "Ứng viên chưa có tên", candidatePosition: candidate.position,
        candidateEmail: candidate.email, detailUrl: `${getPublicAppUrl()}/workspace/${candidate.workspaceId}/candidates/${candidate.id}`,
        idempotencyKey: job.id,
      });
      if (result.delivered !== 1) throw new Error("EMAIL_DELIVERY_FAILED");
      const saved = await prisma.emailOutbox.updateMany({ where: owned, data: { status: "SENT", sentAt: new Date(), leaseUntil: null, leaseToken: null, lastError: null } });
      sent += saved.count;
    } catch (error) {
      await prisma.emailOutbox.updateMany({ where: owned, data: {
        status: "PENDING", leaseUntil: null, leaseToken: null,
        nextAttemptAt: new Date(Date.now() + Math.min(3_600_000, 60_000 * 2 ** Math.min(job.attempts, 6))),
        lastError: error instanceof Error ? error.message.slice(0, 300) : "EMAIL_DELIVERY_FAILED",
      } });
    }
  }
  return { inspected: jobs.length, sent };
}

let busy = false;
let timer: ReturnType<typeof setInterval> | undefined;

export function kickEmailOutbox() {
  if (process.env.EMAIL_OUTBOX_ENABLED === "false" || busy) return;
  busy = true;
  void processEmailOutbox().catch((error) => console.error("Email outbox processing failed", error)).finally(() => { busy = false; });
}

export function startEmailOutbox() {
  if (process.env.EMAIL_OUTBOX_ENABLED === "false" || timer) return;
  kickEmailOutbox();
  timer = setInterval(kickEmailOutbox, 60_000);
  timer.unref();
}
