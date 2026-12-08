/**
 * Seed the two-turn DSH remote session that composer-seat.test.mjs opens.
 *
 * Creates one remote session through the real panel, then sends the two
 * acceptance prompts so the session title becomes "first Windows acceptance
 * prompt" and the transcript has two tall tool cards to expand. Run against a
 * lab in DSH mode (no host scenario); see docs/dsh2pi-windows-acceptance.md.
 *
 * Usage:
 *   PLAYWRIGHT_MODULE="<...>/@playwright/mcp/node_modules/playwright" \
 *     node scripts/windows-acceptance/seed-dsh-session.mjs
 */
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');
const state = join(repo, '.test-dist/rovewire-lab/windows');

function loadPlaywright() {
  for (const spec of [process.env.PLAYWRIGHT_MODULE, 'playwright', 'playwright-core'].filter(Boolean)) {
    try { return require(spec); } catch { /* next */ }
  }
  throw new Error('Playwright is required; set PLAYWRIGHT_MODULE to its module directory.');
}
function resolveUrl() {
  if (process.env.ROVEWIRE_URL) return process.env.ROVEWIRE_URL;
  const logPath = join(state, 'dsh.out.log');
  const match = existsSync(logPath) ? readFileSync(logPath, 'utf8').match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/) : null;
  if (match) return match[0];
  throw new Error('Set ROVEWIRE_URL (the lab has not published a startup URL).');
}
mkdirSync(join(state, 'evidence'), { recursive: true });

const FIRST = 'first Windows acceptance prompt';
const SECOND = 'second Windows acceptance prompt';

const { chromium } = loadPlaywright();
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();

async function dismissOverlays() {
  for (let round = 0; round < 6; round += 1) {
    const acted = await page.evaluate(() => {
      let n = 0;
      for (const d of document.querySelectorAll('[role="dialog"]')) {
        const text = d.textContent || '';
        if (!(text.includes('预览版') || text.includes('开始使用') || text.includes('登录'))) continue;
        const close = [...d.querySelectorAll('button')].find((b) => ['继续', '关闭', 'Close', '我知道了', '知道了'].includes((b.textContent || '').trim()));
        if (close) { close.click(); n += 1; }
      }
      for (const mask of document.querySelectorAll('[class*="_mask_"]')) mask.style.pointerEvents = 'none';
      return n;
    });
    await page.waitForTimeout(350);
    if (acted === 0) break;
  }
}

async function submitText(text) {
  await page.evaluate(() => {
    const t = [...document.querySelectorAll('[data-rovewire-native-chat] [role="textbox"][contenteditable="true"]')]
      .find((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
    if (t) t.focus();
  });
  await page.keyboard.type(text);
  await page.waitForTimeout(250);
  await page.evaluate(() => {
    const b = [...document.querySelectorAll('[data-composer-seat] button')].find((x) => x.getAttribute('aria-label') === '发送消息');
    if (b) b.click();
  });
}

try {
  await page.goto(resolveUrl(), { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3500);
  await dismissOverlays();
  await page.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find((x) => (x.getAttribute('aria-label') || '') === 'Rovewire Connect');
    if (b) b.click();
  });
  await page.waitForTimeout(1600);
  await dismissOverlays();

  // Reuse an existing remote session if present, otherwise create one.
  const hasRow = await page.evaluate(() => document.querySelectorAll('[data-rovewire-session-id]').length > 0);
  if (hasRow) {
    await page.evaluate(() => {
      const el = document.querySelector('[data-rovewire-session-id]');
      if (el) el.click();
    });
    await page.waitForTimeout(1500);
  } else {
    await page.evaluate(() => {
      const b = [...document.querySelectorAll('button')].find((x) => (x.textContent || '').trim() === '+ 新建会话');
      if (b) b.click();
    });
    await page.waitForTimeout(600);
    await page.evaluate(() => {
      const b = [...document.querySelectorAll('button')].find((x) => (x.textContent || '').trim() === '新建会话');
      if (b) b.click();
    });
    await page.waitForTimeout(2500);
  }
  await dismissOverlays();

  let mounted = false;
  for (let i = 0; i < 12 && !mounted; i += 1) {
    mounted = await page.evaluate(() => Boolean(document.querySelector('[data-rovewire-native-chat] [data-composer-seat]')));
    if (!mounted) await page.waitForTimeout(500);
  }
  console.log(`mounted=${mounted}`);
  if (!mounted) throw new Error('Native remote conversation did not mount for seeding');

  await submitText(FIRST);
  await page.waitForTimeout(2500);
  await submitText(SECOND);
  await page.waitForTimeout(2500);
  await dismissOverlays();

  const rows = await page.evaluate(() => [...document.querySelectorAll('[data-rovewire-session-id]')].map((e) => (e.textContent || '').trim()));
  console.log('seeded session rows:', JSON.stringify(rows));
  console.log(rows.some((r) => r.includes(FIRST)) ? 'SEED OK' : 'SEED FAILED');
} catch (error) {
  console.error('SEED ERROR —', error && error.message);
  process.exitCode = 2;
} finally {
  await browser.close();
}
