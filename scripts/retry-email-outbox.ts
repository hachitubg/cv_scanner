import { processEmailOutbox } from "../lib/email-outbox";
import { prisma } from "../lib/prisma";

processEmailOutbox().then((result) => console.log(result)).finally(() => prisma.$disconnect());
