const { processEmailOutbox } = require('../lib/email-outbox.ts');
const { prisma } = require('../lib/prisma.ts');
const jobId = process.argv[2];
process.env.EMAIL_PROVIDER = 'brevo';
process.env.EMAIL_FROM = 'test@example.com';
process.env.BREVO_API_KEY = 'synthetic-test-key';
global.fetch = async (_url, options) => {
  const body = JSON.parse(options.body);
  if (body.headers?.idempotencyKey !== jobId) throw new Error('Unexpected outbox job in test child');
  return Response.json({ messageId: 'synthetic-provider-message' }, { status: 201 });
};
processEmailOutbox([jobId]).then((result) => {
  if (result.sent !== 1) throw new Error('Test retry did not send exactly one job');
}).catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => prisma.$disconnect());
