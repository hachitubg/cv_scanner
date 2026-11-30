import mammoth from "mammoth";

import { extractTextFromImageWithOCR, extractTextFromPdfWithOCR } from "@/lib/parser/ocr";

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp", "bmp", "tif", "tiff"]);
const IMAGE_MIME_PREFIXES = ["image/"];

export function normalizeText(rawText: string) {
  return rawText
    .normalize("NFKC")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u200B\uFEFF\u00AD]/g, "")
    .replace(/([\w.+-]+)[ \t]*@[ \t]*([\w-]+(?:\.[a-z0-9-]+|[ \t]*\.[ \t]+(?:com|net|org|vn|io|edu|gov|co|uk|us|au|de|fr|jp)(?![a-z]))+)/gi,
      (_match, local: string, domain: string) => `${local}@${domain.replace(/[ \t]/g, "")}`)
    .replace(/[•●▪◦·]/g, "\n- ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[‐‑‒–—]/g, "-")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export async function extractTextFromFile(
  fileName: string,
  buffer: Buffer,
  mimeType?: string,
) {
  if (!buffer.length) throw new Error("EMPTY_FILE");
  const text = await extractFile(fileName, buffer, mimeType);
  if (!(text.match(/\p{L}|\p{N}/gu)?.length)) throw new Error("NO_READABLE_TEXT");
  return text;
}

async function extractFile(fileName: string, buffer: Buffer, mimeType?: string) {
  const extension = fileName.split(".").pop()?.toLowerCase();
  const isImageFile =
    Boolean(extension && IMAGE_EXTENSIONS.has(extension)) ||
    IMAGE_MIME_PREFIXES.some((prefix) => mimeType?.startsWith(prefix));

  if (extension === "pdf" || mimeType === "application/pdf") {
    return normalizeText(await extractTextFromPdfWithOCR(buffer));
  }

  if (
    extension === "docx" ||
    mimeType ===
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  ) {
    const parsed = await mammoth.extractRawText({ buffer });
    return normalizeText(parsed.value);
  }

  if (extension === "txt" || mimeType?.startsWith("text/")) {
    const encoding = buffer[0] === 0xff && buffer[1] === 0xfe ? "utf-16le"
      : buffer[0] === 0xfe && buffer[1] === 0xff ? "utf-16be" : "utf-8";
    return normalizeText(new TextDecoder(encoding).decode(buffer));
  }

  if (isImageFile) {
    const ocrText = await extractTextFromImageWithOCR(buffer);
    return normalizeText(ocrText);
  }

  throw new Error("UNSUPPORTED_FILE_TYPE");
}
