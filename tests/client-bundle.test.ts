import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

async function text(relative: string): Promise<string> {
  return await readFile(join(root, relative), 'utf8');
}

test('the local-lab bundle is the packaged bundle with only its module id changed', async () => {
  const packaged = await text('client.js');
  const lab = await text('scripts/local-lab/client.js');
  const packagedLines = packaged.split(/\r?\n/);
  const labLines = lab.split(/\r?\n/);
  const differing = packagedLines
    .map((line, index) => (line === labLines[index] ? undefined : index))
    .filter((index): index is number => index !== undefined);
  assert.deepEqual(differing, [1]);
  assert.equal(packagedLines[1], "  id: '@rovewire-labs/dsh-rovewire',");
  assert.equal(labLines[1], "  id: 'dsh-rovewire-local-lab',");
  assert.equal(packaged.endsWith('\n'), true);
  assert.equal(lab.endsWith('\n'), true);
});

test('the package publishes the browser bundle and stays on a 0.0.x version', async () => {
  const manifest = JSON.parse(await text('package.json')) as {
    version: string;
    files: string[];
    exports: Record<string, string>;
  };
  assert.match(manifest.version, /^0\.0\.\d+$/);
  assert.ok(manifest.files.includes('client.js'));
  assert.ok(manifest.files.includes('dist'));
  assert.equal(manifest.exports['./client'], './client.js');
});

test('the settings card states the replicaPath restart and the middle header stays minimal', async () => {
  const packaged = await text('client.js');
  assert.match(packaged, /修改保存后需重启 DSH 才会按新目录重新绑定运行中的 ReplicaStore/);
  assert.doesNotMatch(packaged, /远端会话 · 只读副本 · 游标/);
  assert.match(packaged, /'Remote'/);
});

test('the remote main panel keeps an embedded management column and releases local state on the layout snapshot', async () => {
  const packaged = await text('client.js');
  assert.match(packaged, /data-rovewire-management/);
  assert.match(packaged, /panelInfo.getSnapshot/);
  assert.match(packaged, /localSessionSelected/);
  assert.doesNotMatch(packaged, /rovewire-debug/);
});

test('the stopped Gateway view keeps only the explanation and the two actions', async () => {
  const packaged = await text('client.js');
  assert.match(packaged, /data-gateway-stopped/);
  assert.match(packaged, /data-gateway-start/);
  assert.match(packaged, /data-gateway-check/);
  assert.match(packaged, /data-gateway-command/);
  assert.match(packaged, /浏览器无法启动本机进程/);
  // The stopped branch returns before any device/session toolbar renders.
  assert.match(packaged, /if \(snapshot\.gateway !== 'ready'\) return h\(GatewayStoppedView/);
});

test('follow loops are bounded and do not loop forever after a failure', async () => {
  const packaged = await text('client.js');
  assert.match(packaged, /var FOLLOW_LIMIT = 5;/);
  assert.match(packaged, /if \(followFailures\.host < FOLLOW_LIMIT\) hostWatch = setTimeout\(followHost, 1500\)/);
  assert.match(packaged, /if \(followFailures\.dsh < FOLLOW_LIMIT\) dshWatch = setTimeout\(followDsh, 1000\)/);
  assert.equal(packaged.split('setTimeout(followHost, 1500)').length - 1, 1, 'no unguarded host retry remains');
  assert.equal(packaged.split('setTimeout(followDsh, 1000)').length - 1, 1, 'no unguarded DSH retry remains');
});
