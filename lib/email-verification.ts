import crypto from "node:crypto";

import { prisma } from "@/lib/prisma";
import { getPublicAppUrl, sendVerificationEmail } from "@/lib/email";

const EMAIL_VERIFICATION_TTL_MS = 15 * 60 * 1000;
const MAX_CODE_ATTEMPTS = 5;

function hashVerificationToken(token: string) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function createVerificationToken() {
  const rawToken = crypto.randomBytes(32).toString("hex");
  const verificationCode = crypto.randomInt(100000, 1000000).toString();

  return {
    rawToken,
    verificationCode,
    tokenHash: hashVerificationToken(rawToken),
    codeHash: hashVerificationToken(verificationCode),
    expiresAt: new Date(Date.now() + EMAIL_VERIFICATION_TTL_MS),
  };
}

export async function issueEmailVerification(user: {
  id: string;
  name: string;
  email: string;
}) {
  const { rawToken, verificationCode, tokenHash, codeHash, expiresAt } =
    createVerificationToken();

  const issued = await prisma.user.updateMany({
    where: { id: user.id, emailVerifiedAt: null, OR: [
      { emailVerificationTokenExpiresAt: null },
      { emailVerificationTokenExpiresAt: { lte: new Date(Date.now() + EMAIL_VERIFICATION_TTL_MS - 60_000) } },
    ] },
    data: {
      emailVerificationTokenHash: `${tokenHash}:${codeHash}:0`,
      emailVerificationTokenExpiresAt: expiresAt,
    },
  });
  if (!issued.count) throw new Error("VERIFICATION_COOLDOWN");

  const verificationUrl = `${getPublicAppUrl()}/verify-email?email=${encodeURIComponent(user.email)}`;
  const delivery = await sendVerificationEmail({
    toEmail: user.email,
    toName: user.name,
    verificationUrl,
    verificationCode,
  });
  if (!delivery.delivered && delivery.provider === "brevo") {
    await prisma.user.updateMany({
      where: { id: user.id, emailVerifiedAt: null, emailVerificationTokenHash: `${tokenHash}:${codeHash}:0` },
      data: { emailVerificationTokenHash: null, emailVerificationTokenExpiresAt: null },
    });
    throw new Error("EMAIL_DELIVERY_FAILED");
  }

  return {
    expiresAt,
    verificationUrl,
    verificationCode,
    ...delivery,
  };
}

function parseStoredVerificationHash(value?: string | null) {
  if (!value) return { tokenHash: null, codeHash: null };

  const [tokenHash, codeHash] = value.split(":");
  return {
    tokenHash: tokenHash || null,
    codeHash: codeHash || null,
  };
}

export async function verifyEmailToken(rawToken: string) {
  const tokenHash = hashVerificationToken(rawToken);

  const user = await prisma.user.findFirst({
    where: {
      OR: [
        { emailVerificationTokenHash: tokenHash },
        { emailVerificationTokenHash: { startsWith: `${tokenHash}:` } },
      ],
    },
    select: {
      id: true,
      name: true,
      email: true,
      emailVerifiedAt: true,
      emailVerificationTokenHash: true,
      emailVerificationTokenExpiresAt: true,
    },
  });

  if (!user) {
    return { status: "invalid" as const };
  }

  if (user.emailVerifiedAt) {
    return { status: "already_verified" as const, email: user.email };
  }

  if (
    !user.emailVerificationTokenExpiresAt ||
    user.emailVerificationTokenExpiresAt.getTime() < Date.now()
  ) {
    return { status: "expired" as const, email: user.email };
  }

  const verified = await prisma.user.updateMany({
    where: { id: user.id, emailVerifiedAt: null,
      emailVerificationTokenHash: user.emailVerificationTokenHash,
      emailVerificationTokenExpiresAt: { gt: new Date() } },
    data: {
      emailVerifiedAt: new Date(),
      emailVerificationTokenHash: null,
      emailVerificationTokenExpiresAt: null,
    },
  });
  if (!verified.count) return { status: "invalid" as const };

  return { status: "verified" as const, email: user.email, name: user.name };
}

export async function verifyEmailCode(email: string, code: string) {
  const normalizedEmail = email.trim().toLowerCase();
  const normalizedCode = code.trim();

  if (!/^\d{6}$/.test(normalizedCode)) {
    return { status: "invalid" as const };
  }

  const user = await prisma.user.findUnique({
    where: { email: normalizedEmail },
    select: {
      id: true,
      name: true,
      email: true,
      emailVerifiedAt: true,
      emailVerificationTokenHash: true,
      emailVerificationTokenExpiresAt: true,
    },
  });

  if (!user) {
    return { status: "invalid" as const };
  }

  if (user.emailVerifiedAt) {
    return { status: "already_verified" as const, email: user.email };
  }

  if (
    !user.emailVerificationTokenExpiresAt ||
    user.emailVerificationTokenExpiresAt.getTime() < Date.now()
  ) {
    return { status: "expired" as const, email: user.email };
  }

  const { codeHash } = parseStoredVerificationHash(
    user.emailVerificationTokenHash,
  );

  const attempts = Number(user.emailVerificationTokenHash?.split(":")[2] ?? 0);
  if (attempts >= MAX_CODE_ATTEMPTS) return { status: "locked" as const };
  // Compare-and-swap reserves an attempt across concurrent requests and restarts.
  const nextHash = `${user.emailVerificationTokenHash?.split(":").slice(0, 2).join(":")}:${attempts + 1}`;
  const reserved = await prisma.user.updateMany({
    where: { id: user.id, emailVerifiedAt: null, emailVerificationTokenHash: user.emailVerificationTokenHash,
      emailVerificationTokenExpiresAt: { gt: new Date() } },
    data: { emailVerificationTokenHash: nextHash },
  });
  if (!reserved.count) return { status: "invalid" as const };

  if (!codeHash || codeHash !== hashVerificationToken(normalizedCode)) {
    return { status: "invalid" as const, email: user.email };
  }

  const verified = await prisma.user.updateMany({
    where: { id: user.id, emailVerificationTokenHash: nextHash, emailVerifiedAt: null,
      emailVerificationTokenExpiresAt: { gt: new Date() } },
    data: {
      emailVerifiedAt: new Date(),
      emailVerificationTokenHash: null,
      emailVerificationTokenExpiresAt: null,
    },
  });

  if (!verified.count) return { status: "invalid" as const };

  return { status: "verified" as const, email: user.email, name: user.name };
}
