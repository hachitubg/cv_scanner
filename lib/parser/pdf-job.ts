import { spawn } from "node:child_process";
import path from "node:path";

export function runPDFJob(buffer: Buffer, signal: AbortSignal, onPage: (num: number, native: string, image?: Buffer) => Promise<void>) {
  if (signal.aborted) return Promise.reject(new Error("OCR_TIMEOUT"));
  return new Promise<void>((resolve, reject) => {
    const worker = spawn(process.execPath, ["--max-old-space-size=256", path.join(process.cwd(), "lib/parser/pdf-worker.cjs")], {
      serialization: "advanced", windowsHide: true,
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abort);
      worker.kill();
      if (error) reject(error); else resolve();
    };
    const abort = () => finish(new Error("OCR_TIMEOUT"));
    signal.addEventListener("abort", abort, { once: true });
    worker.on("message", async (message: { type: string; code?: string; num: number; native: string; image?: Buffer }) => {
      if (settled) return;
      if (message.type === "error") return finish(new Error(message.code));
      if (message.type === "done") return finish();
      if (message.type !== "page") return;
      try {
        await onPage(message.num, message.native, message.image ? Buffer.from(message.image) : undefined);
        if (!settled && worker.connected) worker.send("next");
      } catch (error) { finish(error instanceof Error ? error : new Error("PDF_RENDER_FAILED")); }
    });
    worker.on("error", (error: Error & { code?: string }) => finish(error.code === "ERR_WORKER_OUT_OF_MEMORY" ? new Error("PDF_RESOURCE_LIMIT") : error));
    worker.on("exit", (_code, exitSignal) => { if (!settled) finish(new Error(exitSignal === "SIGABRT" ? "PDF_RESOURCE_LIMIT" : "PDF_WORKER_EXIT")); });
    worker.send({ buffer }, (error) => { if (error) finish(error); });
  });
}
