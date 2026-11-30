export class OCRQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;

  constructor(private readonly capacity = 4, private readonly waitMs = 30_000, private readonly taskMs = 120_000) {}

  run<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.pending >= this.capacity) return Promise.reject(new Error("OCR_BUSY"));
    this.pending++;
    return new Promise<T>((resolve, reject) => {
      let expired = false;
      const waiting = setTimeout(() => { expired = true; reject(new Error("OCR_QUEUE_TIMEOUT")); }, this.waitMs);
      const execute = async () => {
        clearTimeout(waiting);
        if (expired) return;
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const deadline = new Promise<never>((_resolve, fail) => {
            timer = setTimeout(() => {
              controller.abort();
              fail(new Error("OCR_TIMEOUT"));
            }, this.taskMs);
          });
          resolve(await Promise.race([Promise.resolve().then(() => task(controller.signal)), deadline]));
        } catch (error) { reject(error); }
        finally { clearTimeout(timer); }
      };
      this.tail = this.tail.then(execute).finally(() => { this.pending--; });
    });
  }

  async drain() { await this.tail; }
}
