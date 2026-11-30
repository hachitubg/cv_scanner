import { prisma } from "@/lib/prisma";
import { createHash } from "node:crypto";

export async function getActiveUser(id?: string) {
  if (!id) return null;
  const user = await prisma.user.findUnique({
    where: { id },
    select: { id: true, name: true, email: true, role: true, emailVerifiedAt: true, password: true },
  });
  if (!user?.emailVerifiedAt) return null;
  const { password, ...publicUser } = user;
  return { ...publicUser, credentialVersion: createHash("sha256").update(password).digest("hex") };
}
