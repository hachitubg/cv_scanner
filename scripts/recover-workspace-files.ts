import { recoverWorkspaceDeletions } from "../lib/workspace-file-recovery";
import { prisma } from "../lib/prisma";

recoverWorkspaceDeletions().finally(() => prisma.$disconnect());
