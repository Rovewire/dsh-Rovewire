import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createRovewirePlugin } from '../../dist/index.js';
import { createAttachedGateway } from '../../.test-dist/tests/fixtures/fake-gateway.js';
import { LabGateway, WORKSPACE_ID } from './gateway.mjs';

const route = '/rovewire-connect';
const headers = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'self'; object-src 'none'; base-uri 'none'",
};
const device = { id: 'local-simulator', label: '本机模拟设备', workspaces: [
  { id: WORKSPACE_ID, label: '示例工作区 · 白名单' },
] };

export const inject = ['webServer'];

function json(response, code, data) {
  response.writeHead(code, { ...headers, 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(data));
}

async function payload(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 24_000) throw new Error('请求过长');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function apply(ctx) {
  const directory = process.env.ROVEWIRE_LAB_STATE;
  const server = ctx.webServer;
  if (directory === undefined || server.host !== '127.0.0.1') {
    throw new Error('The Rovewire lab requires its own state directory and a loopback DSH Web profile');
  }

  const gateway = new LabGateway(join(directory, 'fixture'));
  const views = new Map();
  let navigation;
  const fiber = ctx.plugin(createRovewirePlugin({
    attach: createAttachedGateway(gateway),
    connect: {
      registerNavigation(entry) {
        navigation = entry;
        return () => { navigation = undefined; views.clear(); };
      },
      confirmFullAccess: async () => false,
    },
  }), {
    transport: 'gateway', gatewayMode: 'attached', storage: 'memory',
    replicaPath: join(directory, 'replica'), device,
  });
  await fiber;

  const unregister = server.register({
    kind: 'prefix', path: route,
    async handler(request, response) {
      const host = request.headers.host;
      if (!['127.0.0.1:' + server.port, 'localhost:' + server.port].includes(host)) {
        return json(response, 403, { message: 'Use the local DSH address' });
      }
      const pathname = new URL(request.url, 'http://' + host).pathname;
      if (request.method === 'GET' && pathname === route + '/health') {
        return json(response, navigation ? 200 : 503, { ready: Boolean(navigation), gateway: 'mock', pid: process.pid });
      }
      if (request.method !== 'POST' || pathname !== route + '/action') {
        return json(response, 404, { message: '未知路由' });
      }
      if (request.headers.origin !== 'http://' + host
          || request.headers['content-type']?.split(';')[0] !== 'application/json') {
        return json(response, 403, { message: '请从 DSH 面板发起请求' });
      }
      if (!navigation) return json(response, 503, { message: '模拟 Gateway 尚未就绪' });
      try {
        const action = await payload(request);
        if (action.type === 'open') {
          const now = Date.now();
          for (const [id, view] of views) if (now - view.lastUsed > 3_600_000) views.delete(id);
          if (views.size >= 128) throw new Error('页面数量已达上限，请重启联调环境');
          const viewId = randomUUID();
          const screen = navigation.open();
          views.set(viewId, { screen, lastUsed: now });
          return json(response, 200, { viewId, device: screen.device, presets: screen.presets });
        }
        const view = views.get(action.viewId);
        if (view === undefined) return json(response, 404, { message: '面板已失效，请刷新后重试' });
        view.lastUsed = Date.now();
        if (action.type === 'create') {
          view.conversation = await view.screen.create(action.selection);
        } else if (action.type === 'recover-creation') {
          const recovered = await view.screen.recoverCreation();
          if (recovered === null) throw new Error('暂无会话回执');
          view.conversation = recovered;
        }
        const conversation = view.conversation;
        if (conversation === undefined) throw new Error('请先新建会话');
        if (action.type === 'submit') {
          if (typeof action.prompt !== 'string' || action.prompt.length > 2000) {
            throw new Error('指令最多 2000 个字符');
          }
          await conversation.submit(action.prompt);
        } else if (action.type === 'recover-turn') {
          await conversation.recoverTurn();
        } else if (action.type === 'sync') {
          await conversation.refresh();
        } else if (action.type === 'detail') {
          return json(response, 200, await conversation.expandDetail(action.cursor));
        } else if (action.type !== 'create' && action.type !== 'recover-creation') {
          return json(response, 400, { message: '未知操作' });
        }
        return json(response, 200, {
          sessionId: conversation.sessionId, canSubmit: conversation.canSubmit, ...await conversation.read(),
        });
      } catch (error) {
        return json(response, 409, { code: error.code, message: error.message });
      }
    },
  });
  ctx.effect(() => () => {
    unregister();
    gateway.close();
    views.clear();
  }, 'rovewire-local-lab');
}
