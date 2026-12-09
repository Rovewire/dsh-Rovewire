/**
 * Windows UI acceptance for the dsh2pi host-session path.
 *
 * Drives the real, isolated DSH Web app in headless Chromium against the local
 * lab gateway (see docs/dsh2pi-windows-acceptance.md). A JSON scenario file
 * selects the mode; the test reads that mode and asserts the matching contract:
 *
 *   enabled        full flow: discovery, marker, two messages into one native
 *                  session, draft + running tool before settle, exactly one
 *                  final and one tool result after, reload without duplicates,
 *                  and detail readable only for an authorized (opened) session.
 *   continue-only  the workspace badge shows continue allowed / create denied,
 *                  and a create request is refused while an existing session
 *                  still opens and runs.
 *   disabled       host_session_v1 is not offered: the panel shows an explicit
 *                  unavailable banner and never an empty session list.
 *
 * The Rust Gateway only runs inside WSL, so this proves the Windows-native Web
 * UI against the in-process lab gateway, not a Windows-native DSH daemon talking
 * QUIC to the Rust gateway.
 *
 * Usage (lab must be running; see docs/dsh2pi-windows-acceptance.md):
 *   PLAYWRIGHT_MODULE="<...>/@playwright/mcp/node_modules/playwright" \
 *     node scripts/windows-acceptance/host-session.test.mjs
 *
 * Environment:
 *   ROVEWIRE_URL       full authenticated URL (default: token from dsh.out.log)
 *   PLAYWRIGHT_MODULE  Playwright module path if not resolvable as "playwright"
 *   EVIDENCE_DIR       defaults to .test-dist/rovewire-lab/windows/evidence
 */
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');
const state = join(repo, '.test-dist/rovewire-lab/windows');

const SESSION_KEY = 'lab-pi:adapter::pi-session-lab';
const LOCKED_KEY = 'lab-pi:adapter::pi-session-locked';
const MARKER = 'lab-host-history-unique-7f3a';
const PROMPT_1 = '第一条消息：请检查工作区';
const PROMPT_2 = '第二条消息：再检查一次';
const FINAL_TEXT = 'Pi 已完成';
const DRAFT_TEXT = '正在生成草稿';
const RUNNING_TOOL_TEXT = '正在检查工作区';

function loadPlaywright() {
  const candidates = [process.env.PLAYWRIGHT_MODULE, 'playwright', 'playwright-core'].filter(Boolean);
  for (const spec of candidates) {
    try { return require(spec); } catch { /* try next */ }
  }
  throw new Error('Playwright is required; set PLAYWRIGHT_MODULE to its module directory.');
}

function resolveUrl() {
  if (process.env.ROVEWIRE_URL) return process.env.ROVEWIRE_URL;
  const logPath = join(state, 'dsh.out.log');
  if (existsSync(logPath)) {
    const match = readFileSync(logPath, 'utf8').match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/);
    if (match) return match[0];
  }
  throw new Error('Set ROVEWIRE_URL (the lab has not published a startup URL).');
}

function readMode() {
  if (process.env.ROVEWIRE_HOST_MODE) return process.env.ROVEWIRE_HOST_MODE;
  const scenarioPath = join(state, 'scenario.json');
  if (existsSync(scenarioPath)) {
    try { return JSON.parse(readFileSync(scenarioPath, 'utf8')).mode || 'enabled'; } catch { /* default */ }
  }
  return 'enabled';
}

const MODE = readMode();
const evidenceDir = process.env.EVIDENCE_DIR || join(state, 'evidence');
mkdirSync(evidenceDir, { recursive: true });

const failures = [];
function check(label, ok, detail) {
  console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${label}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures.push(label);
}

const { chromium } = loadPlaywright();
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();

async function dismissOverlays() {
  for (let round = 0; round < 6; round += 1) {
    const acted = await page.evaluate(() => {
      let n = 0;
      for (const d of document.querySelectorAll('[role="dialog"]')) {
        const text = d.textContent || '';
        if (!(text.includes('预览版') || text.includes('开始使用') || text.includes('登录'))) continue;
        const buttons = [...d.querySelectorAll('button')];
        const close = buttons.find((b) => ['继续', '关闭', 'Close', '我知道了', '知道了'].includes((b.textContent || '').trim()));
        if (close) { close.click(); n += 1; }
      }
      for (const mask of document.querySelectorAll('[class*="_mask_"]')) mask.style.pointerEvents = 'none';
      return n;
    });
    await page.waitForTimeout(350);
    if (acted === 0) break;
  }
}

async function openPanel() {
  await page.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find((x) => (x.getAttribute('aria-label') || '') === 'Rovewire Connect');
    if (b) b.click();
  });
  await page.waitForTimeout(1600);
  await dismissOverlays();
}

async function openRow(key) {
  return page.evaluate((k) => {
    const el = document.querySelector('[data-rovewire-session-id="' + k + '"]');
    if (!el) return false;
    el.click();
    return true;
  }, key);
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

function snapshot() {
  return page.evaluate(() => {
    const strip = document.querySelector('[data-host-live]');
    const chat = document.querySelector('[data-rovewire-native-chat]');
    const chatText = chat ? (chat.innerText || '').replace(/\s+/g, ' ') : '';
    return {
      mounted: Boolean(chat),
      draftSeen: Boolean(strip) && strip.querySelectorAll('[data-host-draft]').length > 0,
      draftText: strip ? [...strip.querySelectorAll('[data-host-draft]')].map((e) => e.textContent).join(' | ') : '',
      runningSeen: Boolean(strip) && strip.querySelectorAll('[data-host-running-tool]').length > 0,
      runningText: strip ? [...strip.querySelectorAll('[data-host-running-tool]')].map((e) => e.textContent).join(' | ') : '',
      finalCount: (chatText.match(/Pi 已完成/g) || []).length,
      toolCards: chat ? chat.querySelectorAll('[data-chat-call-id]').length : 0,
      chatText,
    };
  });
}

async function actionFetch(body) {
  return page.evaluate(async (b) => {
    const reply = await fetch('/rovewire-connect/action' + location.search, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b),
    });
    return await reply.json();
  }, body);
}

let exitCode = 0;
try {
  console.log(`host-session acceptance — mode=${MODE}`);
  await page.goto(resolveUrl(), { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3500);
  await dismissOverlays();
  await openPanel();

  if (MODE === 'disabled') {
    const panel = await page.evaluate(() => ({
      statusKind: document.querySelector('[data-host-status]') ? document.querySelector('[data-host-status]').getAttribute('data-host-status') : null,
      statusText: document.querySelector('[data-host-status]') ? document.querySelector('[data-host-status]').textContent : '',
      sessionRows: document.querySelectorAll('[data-rovewire-session-id]').length,
      badges: document.querySelectorAll('[data-host-can-continue]').length,
    }));
    check('disabled: explicit unavailable banner', panel.statusKind === 'unavailable', `kind=${panel.statusKind} text=${panel.statusText}`);
    check('disabled: no session list (not an empty list pretending success)', panel.sessionRows === 0, `rows=${panel.sessionRows}`);
    check('disabled: no authority badges shown', panel.badges === 0, `badges=${panel.badges}`);
    const shot = join(evidenceDir, `host-session-disabled-${Date.now()}.png`);
    await page.screenshot({ path: shot });
    console.log(`Evidence: ${shot}`);
  } else {
    // ---- Panel: discovery + authority badges ----
    const panel = await page.evaluate(() => {
      const badges = [...document.querySelectorAll('[data-host-can-continue]')].map((e) => ({
        canContinue: e.getAttribute('data-host-can-continue'),
        canCreate: e.getAttribute('data-host-can-create'),
      }));
      return {
        badges,
        sessionKeys: [...document.querySelectorAll('[data-rovewire-session-id]')].map((e) => e.getAttribute('data-rovewire-session-id')),
        banner: document.querySelector('[data-host-status]') ? document.querySelector('[data-host-status]').getAttribute('data-host-status') : null,
      };
    });
    check('discovery: no unavailable banner', panel.banner === null, `banner=${panel.banner}`);
    check('discovery: existing session listed by workspace', panel.sessionKeys.includes(SESSION_KEY), `keys=${JSON.stringify(panel.sessionKeys)}`);
    check('authority: continue is allowed', panel.badges.some((b) => b.canContinue === 'true'), JSON.stringify(panel.badges));
    if (MODE === 'continue-only') {
      check('continue-only: create is denied on every workspace', panel.badges.every((b) => b.canCreate === 'false'), JSON.stringify(panel.badges));
      const created = await actionFetch({ type: 'create', selection: { workspaceId: 'pi-workspace' } });
      check('continue-only: create request refused', created.status !== 'ok', `status=${created.status} code=${created.code}`);
    } else {
      check('enabled: create is allowed on the authorized workspace', panel.badges.some((b) => b.canCreate === 'true'), JSON.stringify(panel.badges));
    }

    // ---- Authorization: a no-read workspace session cannot be opened ----
    if (panel.sessionKeys.includes(LOCKED_KEY)) {
      await openRow(LOCKED_KEY);
      await page.waitForTimeout(1500);
      await dismissOverlays();
      const lockedState = await page.evaluate(() => ({
        alert: Boolean(document.querySelector('[role="alert"]')),
        mounted: Boolean(document.querySelector('[data-rovewire-native-chat]')),
      }));
      check('authorization: locked session cannot be opened', lockedState.mounted === false, `mounted=${lockedState.mounted}`);
    }

    // ---- Open the authorized session; history marker is visible ----
    check('open: session row clicked', await openRow(SESSION_KEY));
    await page.waitForTimeout(2200);
    await dismissOverlays();
    let snap = await snapshot();
    check('open: native conversation mounted', snap.mounted === true);
    check('history: unique marker rendered', snap.chatText.includes(MARKER), `text=${snap.chatText.slice(0, 80)}`);

    // ---- Turn 1: draft + running tool visible, then exactly one final + result ----
    await submitText(PROMPT_1);
    let sawDraft = false;
    let sawRunning = false;
    let finalAfterTurn1 = 0;
    let toolsAfterTurn1 = 0;
    for (let elapsed = 200; elapsed <= 4000; elapsed += 200) {
      await page.waitForTimeout(200);
      snap = await snapshot();
      if (snap.draftSeen && snap.draftText.includes(DRAFT_TEXT)) sawDraft = true;
      if (snap.runningSeen && snap.runningText.includes(RUNNING_TOOL_TEXT)) sawRunning = true;
      if (snap.finalCount >= 1 && !snap.draftSeen && !snap.runningSeen) {
        finalAfterTurn1 = snap.finalCount;
        toolsAfterTurn1 = snap.toolCards;
        break;
      }
    }
    check('live: ephemeral text draft visible before settle', sawDraft);
    check('live: tool_started running row visible before settle', sawRunning);
    check('settle: exactly one final in the native session', finalAfterTurn1 === 1, `final=${finalAfterTurn1}`);
    check('settle: exactly one tool result', toolsAfterTurn1 === 1, `tools=${toolsAfterTurn1}`);
    check('turn 1: prompt rendered in transcript', snap.chatText.includes(PROMPT_1));

    // ---- Reload: no duplicated final or tool result ----
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(3500);
    await dismissOverlays();
    await openPanel();
    await openRow(SESSION_KEY);
    await page.waitForTimeout(2200);
    await dismissOverlays();
    snap = await snapshot();
    check('reload: marker still present exactly once', (snap.chatText.match(new RegExp(MARKER, 'g')) || []).length === 1, `count=${(snap.chatText.match(new RegExp(MARKER, 'g')) || []).length}`);
    check('reload: still exactly one final (no duplicate)', snap.finalCount === 1, `final=${snap.finalCount}`);
    check('reload: still exactly one tool result (no duplicate)', snap.toolCards === 1, `tools=${snap.toolCards}`);

    // ---- Turn 2: a second message writes back to the same native session ----
    await submitText(PROMPT_2);
    let finalAfterTurn2 = 0;
    let toolsAfterTurn2 = 0;
    for (let elapsed = 200; elapsed <= 4000; elapsed += 200) {
      await page.waitForTimeout(200);
      snap = await snapshot();
      if (snap.finalCount >= 2 && !snap.draftSeen && !snap.runningSeen) {
        finalAfterTurn2 = snap.finalCount;
        toolsAfterTurn2 = snap.toolCards;
        break;
      }
    }
    check('turn 2: two finals in the same native session', finalAfterTurn2 === 2, `final=${finalAfterTurn2}`);
    check('turn 2: two tool results', toolsAfterTurn2 === 2, `tools=${toolsAfterTurn2}`);
    check('turn 2: both prompts share one transcript', snap.chatText.includes(PROMPT_1) && snap.chatText.includes(PROMPT_2));

    // ---- Details: readable for an authorized opened session, refused otherwise ----
    const sync = await actionFetch({ type: 'sync', sessionId: SESSION_KEY });
    const toolRow = sync && sync.status === 'ok' && sync.view
      ? [...sync.view.rows].reverse().find((row) => row.kind === 'tool' && row.hasDetail)
      : undefined;
    if (toolRow) {
      const detail = await actionFetch({ type: 'detail', sessionId: SESSION_KEY, cursor: toolRow.cursor });
      const ok = detail.status === 'ok' && detail.detail && detail.detail.state === 'verified'
        && /^[0-9a-f]{64}$/.test(detail.detail.sha256 || '') && String(detail.detail.content || '').includes('lab host simulation');
      check('details: authorized session returns verified detail with matching digest', ok,
        `state=${detail.detail && detail.detail.state} sha=${detail.detail && String(detail.detail.sha256).slice(0, 12)}`);
    } else {
      check('details: tool row with a detail reference is present', false, 'no tool row');
    }
    const denied = await actionFetch({ type: 'detail', sessionId: LOCKED_KEY, cursor: 1 });
    check('details: an unopened/unauthorized session cannot read detail', denied.status === 'error', `status=${denied.status} code=${denied.code}`);

    const shot = join(evidenceDir, `host-session-${MODE}-${Date.now()}.png`);
    await page.screenshot({ path: shot });
    const record = join(evidenceDir, `host-session-${MODE}-${Date.now()}.json`);
    writeFileSync(record, JSON.stringify({ mode: MODE, finalAfterTurn1, toolsAfterTurn1, finalAfterTurn2, toolsAfterTurn2 }, null, 2) + '\n');
    console.log(`Evidence: ${shot}\n          ${record}`);
  }

  if (failures.length > 0) {
    console.error(`\nRESULT: FAIL (${failures.length}) in mode=${MODE}`);
    exitCode = 1;
  } else {
    console.log(`\nRESULT: PASS in mode=${MODE}`);
  }
} catch (error) {
  console.error('RESULT: ERROR —', error && error.message);
  exitCode = 2;
} finally {
  await browser.close();
}
process.exitCode = exitCode;
