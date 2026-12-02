import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AGENT_PROFILE_SCHEMA, authorizeWorkspace, READ_ONLY_PRESET, RemoteLifecycleGate, SESSION_EVENT_SCHEMA,
} from '../../dist/index.js';
import { FakeCore } from '../../.test-dist/tests/fixtures/fake-gateway.js';

export const WORKSPACE_ID = 'sample-workspace';

// The simulator never executes tools, so its ceiling may allow the lab-only
// Full Access preset. This is a test fixture, not a production policy default.
export const LAB_CEILING = { software: 'dsh', workspaceWrite: true, network: true };
export const LAB_PERMISSION_PRESETS = [
  READ_ONLY_PRESET,
  {
    id: 'full-access',
    label: 'Full access (lab)',
    profile: {
      schema: AGENT_PROFILE_SCHEMA,
      software: 'dsh',
      permissions: { workspace_write: true, network: true, approval_policy: 'never' },
    },
  },
];
const tool = { name: 'workspace_inventory', operation: 'inspect', summary: '3 entries in the simulated workspace' };
const samples = ['README.md', 'fixtures/', 'src/'];
const digest = (content) => createHash('sha256').update(content).digest('hex');
const failure = (code, message) => JSON.stringify({ status: 'error', body: { code, message } });
const success = (method, data) => JSON.stringify({ status: 'ok', body: { method, data } });

export class LabGateway extends FakeCore {
  #sessions = new Map();
  #requests = new Map();
  #details = new Map();
  #running = new Set();
  #lifecycle = new RemoteLifecycleGate();
  #shutdown = new AbortController();
  #fixtureDirectory;

  constructor(fixtureDirectory) {
    super();
    this.#fixtureDirectory = fixtureDirectory;
  }

  close() {
    this.#shutdown.abort();
    this.#lifecycle.close();
  }

  async handle(text) {
    const input = JSON.parse(text);
    const { method, request_id: requestId, session_id: sessionId } = input;
    if (!method) return super.handle(text);
    if (method === 'lookup') {
      const prior = this.#requests.get(requestId);
      return prior === undefined ? success(method, { kind: 'not_found' }) : prior.core.handle(text);
    }
    if (method === 'create_session') {
      const prior = this.#requests.get(requestId);
      if (prior !== undefined) {
        return prior.text === text ? prior.core.handle(text) : failure('conflict', 'Request ID already used');
      }
      if (this.#sessions.size >= 128) return failure('backpressure', 'Local lab Session limit reached');
      try {
        await authorizeWorkspace(
          { directories: [{ id: WORKSPACE_ID, directory: this.#fixtureDirectory }], ceiling: LAB_CEILING },
          input.workspace_id, JSON.parse(input.profile_json),
          { canEnforce: async () => true }, // The simulator performs only in-memory fixture operations.
        );
      } catch (error) {
        return failure('grant_denied', error.message);
      }
      const core = new FakeCore({ sessionId: randomUUID() });
      const reply = await core.handle(text);
      this.#sessions.set(core.sessionId, core);
      this.#requests.set(requestId, { core, text });
      this.#details.set(core.sessionId, new Map());
      return reply;
    }

    const core = this.#sessions.get(sessionId);
    if (core === undefined) return failure('not_found', 'Unknown lab Session');
    if (method === 'get_detail') {
      const detail = this.#details.get(sessionId).get(input.detail_ref);
      if (detail === undefined) return failure('not_found', 'Unknown detail reference');
      if (digest(detail.content) !== detail.sha256) return failure('gateway_unavailable', 'Detail digest mismatch');
      return success(method, detail.content);
    }
    if (method !== 'submit_turn') return core.handle(text);

    const prior = this.#requests.get(requestId);
    if (prior !== undefined) {
      if (prior.text !== text) return failure('conflict', 'Request ID already used');
      const found = JSON.parse(await core.handle(JSON.stringify({ method: 'lookup', request_id: requestId })));
      return success(method, found.body.data.record);
    }
    if (this.#running.has(sessionId)) return failure('backpressure', 'The previous turn is running');
    if (this.#requests.size >= 1024) return failure('backpressure', 'Local lab request limit reached');
    this.#running.add(sessionId);
    try {
      const reply = await core.handle(text);
      const { status, body } = JSON.parse(reply);
      if (status !== 'ok') { this.#running.delete(sessionId); return reply; }
      this.#requests.set(requestId, { core, text });
      const binding = { sessionId, requestId };
      const release = this.#lifecycle.bind(binding);
      void this.#run(core, binding, body.data, input.prompt)
        .catch((error) => { if (error.name !== 'AbortError') console.error('Rovewire simulation failed:', error); })
        .finally(() => { release(); this.#running.delete(sessionId); });
      return reply;
    } catch (error) {
      this.#running.delete(sessionId);
      throw error;
    }
  }

  async #run(core, binding, turn, prompt) {
    const { sessionId } = binding;
    const state = core.sessions.get(sessionId);
    const taskId = turn.task_id;
    const attemptId = turn.attempt_id;
    const stepId = randomUUID();
    const events = (entries) => this.#lifecycle.forward(binding, async () => {
      for (const [event_kind, payload] of entries) {
        state.log.push({
          schema: SESSION_EVENT_SCHEMA, session_id: sessionId, session_cursor: state.log.length + 1,
          event_kind, occurred_at: Math.floor(Date.now() / 1000),
          task_id: taskId, attempt_id: attemptId, step_id: stepId, payload,
        });
      }
    });
    const pause = (ms) => delay(ms, undefined, { signal: this.#shutdown.signal, ref: false });
    await events([
      ['task_state', { state: 'running' }],
      ['attempt_state', { outcome: 'running' }],
      ['reasoning_text', { text: 'The simulator will inspect the bundled workspace fixture.' }],
    ]);
    await pause(450);
    await events([
      ['step_state', { state: 'running' }],
      ['tool_call', { ...tool, status: 'running', summary: 'Reading the fixture inventory…' }],
    ]);
    await pause(950);
    const detailRef = 'inventory-' + stepId;
    const content = JSON.stringify({ source: 'local simulation', entries: samples }, null, 2);
    this.#details.get(sessionId).set(detailRef, { content, sha256: digest(content) });
    await events([
      ['tool_call', { ...tool, status: 'completed', detail_ref: detailRef }],
      ['step_state', { state: 'completed' }],
      ['host.event', { optional: true, host: 'dsh-rovewire-local-lab', event: 'fixture.read', render_hint: 'omit' }],
      ['agent_output', { text: 'Simulated result for “' + prompt + '”: ' + samples.join(', ') + '.' }],
      ['attempt_state', { outcome: 'completed' }],
      ['task_state', { state: 'completed' }],
    ]);
    state.tasks = state.tasks.map((task) => task.task_id === taskId
      ? { ...task, state: 'completed', attempts: task.attempts.map((attempt) => ({ ...attempt, outcome: 'completed' })) }
      : task);
  }
}
