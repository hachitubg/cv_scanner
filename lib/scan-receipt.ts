import { createHash, createHmac, timingSafeEqual } from "node:crypto";

function signature(value: string) {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) throw new Error("MISSING_SIGNING_SECRET");
  return createHmac("sha256", secret).update(value).digest("base64url");
}

export function issueScanReceipt(userId: string, buffer: Buffer, rawText: string) {
  const payload = Buffer.from(JSON.stringify({ userId, hash: createHash("sha256").update(buffer).digest("hex"), rawText, expires: Date.now() + 60 * 60 * 1000 })).toString("base64url");
  return `${payload}.${signature(payload)}`;
}

export function readScanReceipt(receipt: string, userId: string, buffer: Buffer) {
  if (receipt.length > 4_000_000) return null;
  try {
    const [payload, supplied, extra] = receipt.split(".");
    if (extra || !payload || !supplied) return null;
    const expected = signature(payload);
    if (supplied.length !== expected.length || !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) return null;
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (data.userId !== userId || data.expires < Date.now() || data.hash !== createHash("sha256").update(buffer).digest("hex") || typeof data.rawText !== "string") return null;
    return data.rawText as string;
  } catch { return null; }
}
