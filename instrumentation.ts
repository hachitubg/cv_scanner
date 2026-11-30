export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.NEXT_PHASE !== "phase-production-build") {
    const { recoverWorkspaceDeletions } = await import("./lib/workspace-file-recovery");
    await recoverWorkspaceDeletions();
    const { startEmailOutbox } = await import("./lib/email-outbox");
    startEmailOutbox();
  }
}
