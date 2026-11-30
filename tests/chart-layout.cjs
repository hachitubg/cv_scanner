const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const { loadEnvConfig } = require('@next/env');
const { encode } = require('next-auth/jwt');
const { prisma } = require('../lib/prisma.ts');
const { getActiveUser } = require('../lib/active-user.ts');
const { chromium } = require(process.env.CV_PLAYWRIGHT_MODULE || 'playwright');

(async () => {
  loadEnvConfig(process.cwd());
  const base = process.env.CV_TEST_HTTP_URL;
  assert.match(base || '', /^http:\/\/localhost:\d+$/);
  const user = await prisma.user.findFirstOrThrow({ where: { role: 'ADMIN', emailVerifiedAt: { not: null } } });
  const workspace = await prisma.workspace.findFirstOrThrow();
  const active = await getActiveUser(user.id);
  const token = await encode({ secret: process.env.NEXTAUTH_SECRET, token: { id: user.id, sub: user.id, role: 'ADMIN', credentialVersion: active.credentialVersion } });
  const browser = await chromium.launch({ headless: true, ...(process.env.CV_BROWSER_PATH ? { executablePath: process.env.CV_BROWSER_PATH } : {}) });
  const context = await browser.newContext();
  const messages = [];
  const errors = [];
  try {
    await context.addCookies([{ name: 'next-auth.session-token', value: token, domain: 'localhost', path: '/', httpOnly: true, sameSite: 'Lax' }]);
    const page = await context.newPage();
    page.on('console', (message) => { if (['warning', 'error'].includes(message.type())) messages.push(message.text()); });
    page.on('pageerror', (error) => errors.push(error.message));
    await fs.mkdir(path.join(process.cwd(), 'logs'), { recursive: true });
    for (const viewport of [{ name: 'desktop', width: 1440, height: 1000 }, { name: 'mobile', width: 390, height: 844 }]) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      for (const route of [{ name: 'workspace', url: `/workspace/${workspace.id}/dashboard`, count: 3 }, { name: 'admin', url: '/admin', count: 2 }]) {
        await page.goto(base + route.url, { waitUntil: 'networkidle' });
        await page.waitForFunction((count) => {
          const containers = [...document.querySelectorAll('[data-chart-container]')];
          return containers.length === count && containers.every((element) => {
            const rect = element.querySelector('.recharts-surface')?.getBoundingClientRect();
            return rect && rect.width > 0 && rect.height > 0;
          });
        }, route.count);
        await page.evaluate(() => { document.querySelector('[data-chart-container]').style.display = 'none'; });
        await page.waitForFunction(() => !document.querySelector('[data-chart-container]')?.querySelector('.recharts-surface'));
        await page.evaluate(() => { document.querySelector('[data-chart-container]').style.display = ''; });
        await page.waitForFunction(() => document.querySelector('[data-chart-container]')?.querySelector('.recharts-surface')?.getBoundingClientRect().width > 0);
        const sizes = await page.locator('[data-chart-container]').evaluateAll((elements) => elements.map((element) => {
          const rect = element.getBoundingClientRect(); return { width: rect.width, height: rect.height };
        }));
        assert.ok(sizes.every((size) => size.width > 0 && size.height > 0));
        // Recharts animations last 1.5s; capture their completed geometry.
        await page.waitForTimeout(1800);
        await page.screenshot({ path: path.join(process.cwd(), 'logs', `charts-${route.name}-${viewport.name}.png`), fullPage: true });
        console.log(JSON.stringify({ route: route.name, viewport: viewport.name, charts: sizes.length, positiveDimensions: true, hiddenAndRestored: true }));
      }
    }
    const chartWarnings = messages.filter((message) => /width\(-|height\(-|width.*height.*chart.*greater|chart.*greater than 0/i.test(message));
    assert.deepEqual(chartWarnings, []);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ chartWarnings: chartWarnings.length, pageErrors: errors.length }));
  } finally { await context.close(); await browser.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => prisma.$disconnect());
