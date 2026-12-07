/**
 * Windows UI regression: the remote composer stays pinned to the bottom of the
 * conversation pane through tool-card expansion.
 *
 * The lab composes the pinned Conversation by rendering the `conversation.content`
 * factory directly (no `.root[data-phase=active]` ancestor), so the native
 * active-phase rules that grow the transcript view area and pin the composer
 * seat never match. Before the scoped fix in `scripts/local-lab/client.js` a
 * tall, expanded tool card left the static composer floating mid-transcript.
 *
 * This test drives the live isolated lab with headless Chromium, expands every
 * disclosure in the transcript, and asserts:
 *   1. the composer's bottom edge stays within a small tolerance of the
 *      conversation pane bottom (before and after expansion);
 *   2. the composer stays visible inside the pane; and
 *   3. no transcript text overlaps the composer band (the last message sits
 *      above the composer top).
 *
 * Set SIMULATE_OLD=1 to strip the scoped style first; the test then reports the
 * regression (proving the assertions catch the old layout) and exits non-zero.
 *
 * Usage (lab must be running; see docs/dsh2pi-windows-acceptance.md):
 *   PLAYWRIGHT_MODULE="<...>/@playwright/mcp/node_modules/playwright" \
 *     node scripts/windows-acceptance/composer-seat.test.mjs
 *
 * Environment:
 *   ROVEWIRE_URL       full authenticated URL (default: token read from dsh.out.log)
 *   PLAYWRIGHT_MODULE  Playwright module path if not resolvable as "playwright"
 *   EVIDENCE_DIR       defaults to .test-dist/rovewire-lab/windows/evidence
 *   SIMULATE_OLD       "1" to remove the fix and demonstrate the failure
 */
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');

function loadPlaywright() {
  const candidates = [process.env.PLAYWRIGHT_MODULE, 'playwright', 'playwright-core'].filter(Boolean);
  for (const spec of candidates) {
    try { return require(spec); } catch { /* try next */ }
  }
  throw new Error('Playwright is required; set PLAYWRIGHT_MODULE to its module directory.');
}

function resolveUrl() {
  if (process.env.ROVEWIRE_URL) return process.env.ROVEWIRE_URL;
  const logPath = join(repo, '.test-dist/rovewire-lab/windows/dsh.out.log');
  if (existsSync(logPath)) {
    const match = readFileSync(logPath, 'utf8').match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/);
    if (match) return match[0];
  }
  throw new Error('Set ROVEWIRE_URL (the lab has not published a startup URL).');
}

const TOL_BOTTOM = 2; // composer bottom vs pane bottom (px)
const TOL_OVERLAP = 2; // transcript last message vs composer top (px)
const SESSION_TITLE = 'first Windows acceptance prompt';
const SIMULATE_OLD = process.env.SIMULATE_OLD === '1';

const evidenceDir = process.env.EVIDENCE_DIR || join(repo, '.test-dist/rovewire-lab/windows/evidence');
mkdirSync(evidenceDir, { recursive: true });

const { chromium } = loadPlaywright();
const browser = await chromium.launch({ headless: true });
// Short viewport so the fixed two-turn fixture overflows after expansion and
// the composer's stickiness is actually exercised.
const context = await browser.newContext({ viewport: { width: 1440, height: 540 } });
const page = await context.newPage();

async function dismissOverlays() {
  for (let round = 0; round < 5; round += 1) {
    const acted = await page.evaluate(() => {
      const seen = [];
      for (const d of document.querySelectorAll('[role="dialog"]')) {
        const text = d.textContent || '';
        const relevant = text.includes('预览版') || text.includes('开始使用') || text.includes('登录');
        if (!relevant) continue;
        const buttons = [...d.querySelectorAll('button')];
        const close = buttons.find((b) => ['继续', '关闭', 'Close', '我知道了', '知道了'].includes((b.textContent || '').trim()))
          || buttons.find((b) => /关闭|Close/.test(b.getAttribute('aria-label') || ''));
        if (close) { close.click(); seen.push(text.slice(0, 12)); }
      }
      for (const mask of document.querySelectorAll('[class*="_mask_"]')) mask.style.pointerEvents = 'none';
      return seen.length;
    });
    await page.waitForTimeout(400);
    if (acted === 0) break;
  }
}

async function jsClick(predicate) {
  return page.evaluate((src) => {
    const fn = new Function('b', `return (${src})(b);`);
    const button = [...document.querySelectorAll('button')].find(fn);
    if (!button) return false;
    button.click();
    return true;
  }, predicate);
}

async function expandAllInPane() {
  for (let round = 0; round < 6; round += 1) {
    await dismissOverlays();
    const clicked = await page.evaluate(() => {
      let count = 0;
      for (const b of document.querySelectorAll('button[aria-expanded="false"]')) {
        const r = b.getBoundingClientRect();
        if (!(r.width > 0 && r.x >= 280 && r.x < 1170 && r.y > 60 && r.y < window.innerHeight - 20)) continue;
        const text = b.textContent || '';
        if (text.includes('已完成') || text.includes('已调用工具') || text.includes('workspace_inventory')
          || text.includes('工具调用') || text.includes('思考')) {
          b.click();
          count += 1;
        }
      }
      return count;
    });
    await page.waitForTimeout(450);
    if (clicked === 0) break;
  }
  await dismissOverlays();
}

// Rest the transcript at the floor before measuring: the normal reading
// position, where a correctly pinned composer sits below the last message.
async function scrollToBottom() {
  await page.evaluate(() => {
    const scroll = document.querySelector('[data-conversation-scroll]');
    if (scroll) scroll.scrollTop = scroll.scrollHeight;
  });
  await page.waitForTimeout(400);
}

// Returns the pane (scroll body) and composer seat boxes, plus the lowest
// transcript text bottom (excluding the composer subtree) so we can detect the
// composer overlapping the last message.
function measure() {
  return page.evaluate(() => {
    const rect = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), top: Math.round(r.top), bottom: Math.round(r.bottom) };
    };
    const scroll = document.querySelector('[data-conversation-scroll]');
    const seat = document.querySelector('[data-composer-seat]');
    const seatStyle = seat ? getComputedStyle(seat) : null;
    let lastTextBottom = null;
    if (scroll) {
      const pane = scroll.getBoundingClientRect();
      const walker = document.createTreeWalker(scroll, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (!node.nodeValue || !node.nodeValue.trim()) continue;
        const el = node.parentElement;
        if (!el || el.closest('[data-composer-seat]')) continue;
        const r = el.getBoundingClientRect();
        if (r.height < 2 || r.width < 2 || r.bottom > pane.bottom + 1) continue;
        if (lastTextBottom === null || r.bottom > lastTextBottom) lastTextBottom = r.bottom;
      }
    }
    return {
      pane: rect(scroll),
      composer: rect(seat),
      composerPosition: seatStyle ? seatStyle.position : null,
      lastTextBottom: lastTextBottom === null ? null : Math.round(lastTextBottom),
      scrollHeight: scroll ? scroll.scrollHeight : null,
      clientHeight: scroll ? scroll.clientHeight : null,
    };
  });
}

const failures = [];
function check(label, ok, detail) {
  console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${label}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures.push(label);
}

function assertPinned(state, phase) {
  const { pane, composer, composerPosition, lastTextBottom } = state;
  if (!pane || !composer) {
    failures.push(`${phase}: missing pane/composer`);
    console.log(`  [FAIL] ${phase}: pane or composer not found`);
    return;
  }
  const bottomDelta = Math.abs(composer.bottom - pane.bottom);
  check(`${phase}: composer bottom within ${TOL_BOTTOM}px of pane bottom`,
    bottomDelta <= TOL_BOTTOM, `composer.bottom=${composer.bottom} pane.bottom=${pane.bottom} delta=${bottomDelta}`);
  check(`${phase}: composer visible inside pane`,
    composer.h > 20 && composer.top >= pane.top - 1 && composer.bottom <= pane.bottom + TOL_BOTTOM,
    `top=${composer.top} h=${composer.h} paneTop=${pane.top}`);
  check(`${phase}: composer positioned sticky`, composerPosition === 'sticky', `position=${composerPosition}`);
  if (lastTextBottom !== null) {
    check(`${phase}: transcript last text above composer (no overlap)`,
      lastTextBottom <= composer.top + TOL_OVERLAP, `lastTextBottom=${lastTextBottom} composerTop=${composer.top}`);
  }
}

try {
  await page.goto(resolveUrl(), { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3500);
  await dismissOverlays();

  // Open the Rovewire right panel (retry: the panel can be closed by overlays).
  await jsClick(`(b)=>((b.getAttribute('aria-label')||'')==='Rovewire Connect')`);
  await page.waitForTimeout(1500);
  await dismissOverlays();

  // Open the seeded session row, retrying the footer if the panel did not open.
  let opened = false;
  for (let attempt = 0; attempt < 3 && !opened; attempt += 1) {
    const hasRow = await page.evaluate((title) =>
      [...document.querySelectorAll('button')].some((b) => (b.textContent || '').includes(title) && b.offsetParent !== null),
    SESSION_TITLE);
    if (!hasRow) { await jsClick(`(b)=>((b.getAttribute('aria-label')||'')==='Rovewire Connect')`); await page.waitForTimeout(1200); await dismissOverlays(); }
    opened = await jsClick(`(b)=>((b.textContent||'').includes('${SESSION_TITLE}')&&b.offsetParent!==null)`);
    await page.waitForTimeout(1500);
    await dismissOverlays();
  }

  if (!opened) {
    const shotFail = join(evidenceDir, `composer-seat-${SIMULATE_OLD ? 'old' : 'fixed'}-open-failed.png`);
    await page.screenshot({ path: shotFail });
    const texts = await page.evaluate(() => [...document.querySelectorAll('button')].filter((b) => b.offsetParent !== null).map((b) => (b.textContent || '').trim().slice(0, 30)).filter(Boolean));
    throw new Error(`Could not open the "${SESSION_TITLE}" session row. Visible buttons: ${JSON.stringify(texts)}; screenshot ${shotFail}`);
  }
  const nativeChat = await page.locator('[data-rovewire-native-chat]').count();
  if (nativeChat !== 1) throw new Error('Native remote Conversation did not mount');

  if (SIMULATE_OLD) {
    // Remove the scoped fix to reproduce the pre-fix layout.
    await page.evaluate(() => {
      const style = document.querySelector('style[data-rovewire-native-seat]');
      if (style) style.remove();
    });
    await page.waitForTimeout(300);
  }

  await scrollToBottom();
  const before = await measure();
  console.log('BEFORE (collapsed) boxes:', JSON.stringify(before));

  await expandAllInPane();
  await page.waitForTimeout(1000);
  await dismissOverlays();
  await scrollToBottom();
  const after = await measure();
  console.log('AFTER (expanded) boxes: ', JSON.stringify(after));

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const shot = join(evidenceDir, `composer-seat-${SIMULATE_OLD ? 'old' : 'fixed'}-${timestamp}.png`);
  const boxes = join(evidenceDir, `composer-seat-${SIMULATE_OLD ? 'old' : 'fixed'}-${timestamp}.json`);
  await page.screenshot({ path: shot });
  writeFileSync(boxes, JSON.stringify({ simulatedOld: SIMULATE_OLD, before, after, tolerances: { TOL_BOTTOM, TOL_OVERLAP } }, null, 2) + '\n');

  console.log('\nAssertions:');
  assertPinned(before, 'before-expand');
  assertPinned(after, 'after-expand');

  console.log(`\nEvidence: ${shot}\n          ${boxes}`);

  const overflow = after.scrollHeight !== null && after.clientHeight !== null && after.scrollHeight > after.clientHeight + 10;
  console.log(`Transcript overflow after expansion: ${overflow} (scrollHeight=${after.scrollHeight}, clientHeight=${after.clientHeight})`);

  if (failures.length > 0) {
    console.error(`\nRESULT: FAIL (${failures.length} assertion(s)) in ${SIMULATE_OLD ? 'simulated-old' : 'fixed'} mode`);
    process.exitCode = 1;
  } else {
    console.log(`\nRESULT: PASS in ${SIMULATE_OLD ? 'simulated-old' : 'fixed'} mode`);
  }
} catch (error) {
  console.error('RESULT: ERROR —', error && error.message);
  process.exitCode = 2;
} finally {
  await browser.close();
}
