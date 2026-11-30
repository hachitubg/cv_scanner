import { createWorker, OEM, PSM } from "tesseract.js";
import { OCRQueue } from "@/lib/parser/ocr-queue";
import { runPDFJob } from "@/lib/parser/pdf-job";
import { selectPageText } from "@/lib/parser/text-quality";

const OCR_LANGUAGES = "eng+vie";

let workerPromise: Promise<Awaited<ReturnType<typeof createWorker>>> | null = null;
const recognitionQueue = new OCRQueue();

export async function terminateOCRWorker() {
  await recognitionQueue.drain();
  const pending = workerPromise;
  workerPromise = null;
  if (pending) await (await pending).terminate();
}

function normalizeOcrText(value: string) {
  return value
    .replace(/\r/g, "\n")
    .replace(/[|]{2,}/g, "|")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function getWorker() {
  if (!workerPromise) {
    const pending = createWorker(OCR_LANGUAGES, OEM.LSTM_ONLY, {
      logger: () => undefined,
    }).then(async (worker) => {
      try {
        await worker.setParameters({ tessedit_pageseg_mode: PSM.AUTO, user_defined_dpi: "300" });
        return worker;
      } catch (error) {
        await worker.terminate().catch(() => undefined);
        throw error;
      }
    }).catch((error) => {
      if (workerPromise === pending) workerPromise = null;
      throw error;
    });
    workerPromise = pending;
  }

  return workerPromise;
}

export async function extractTextFromImageWithOCR(buffer: Buffer) {
  return recognitionQueue.run((signal) => recognizeImage(buffer, signal));
}

async function recognizeImage(buffer: Buffer, signal: AbortSignal) {
  const pendingWorker = getWorker();
  const abort = () => {
    workerPromise = null;
    // Initialization can finish after the deadline; terminate that late worker too.
    void pendingWorker.then((worker) => worker.terminate()).catch(() => undefined);
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    const worker = await pendingWorker;
    signal.throwIfAborted();
    const { data: { text } } = await worker.recognize(buffer);
    return normalizeOcrText(text);
  } catch (error) {
    if (!signal.aborted) abort();
    throw error;
  } finally { signal.removeEventListener("abort", abort); }
}

export async function extractTextFromPdfWithOCR(
  buffer: Buffer,
  selectedPages?: number[],
  onPage?: (page: number, text: string) => void,
) {
  return recognitionQueue.run((signal) => recognizePdf(buffer, selectedPages, onPage, signal));
}

async function recognizePdf(buffer: Buffer, selectedPages: number[] | undefined, onPage: ((page: number, text: string) => void) | undefined, signal: AbortSignal) {
  const pageTexts: string[] = [];
  await runPDFJob(buffer, signal, async (num, native, image) => {
    if (selectedPages && !selectedPages.includes(num)) return;
    const text = image ? selectPageText(native, await recognizeImage(image, signal)) : native;
    onPage?.(num, text);
    pageTexts.push(text);
  });
  return normalizeOcrText(pageTexts.join("\n\n"));
}
