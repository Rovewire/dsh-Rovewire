import { randomBytes } from 'node:crypto';
import { GatewayError } from './gateway-wire.js';
import { dshSubmissionScope, type GatewayTransport } from './gateway-transport.js';
import { isRecord, type JsonValue } from './json.js';
import type { RemoteUiSettingsController } from './remote-ui.js';
import type { RemoteDevice } from './workspace-policy.js';

const UNREGISTERED = '__unregistered';

/** Device session access uses the peer's current DSH catalog and event log. */
export class DshRequesterUi {
  constructor(
    private readonly transport: GatewayTransport,
    private readonly device: RemoteDevice | undefined,
    private readonly settings: RemoteUiSettingsController,
  ) {}

  async state() {
    const deviceId = this.device?.id ?? 'dsh-peer';
    const data = record(await this.transport.dshSession({ op: 'catalog' }));
    const workspaces = array(data.workspaces).map((entry) => {
      const value = record(entry);
      return { id: text(value.id), label: text(value.path), canCreate: value.can_create === true };
    });
    const sessions = array(data.sessions).map((entry) => {
      const value = record(entry);
      return summary(text(value.id), deviceId, typeof value.workspace_id === 'string' ? value.workspace_id : UNREGISTERED,
        typeof value.title === 'string' ? value.title : 'Untitled remote session', value.running === true);
    });
    if (sessions.some((session) => session.workspaceId === UNREGISTERED)) {
      workspaces.push({ id: UNREGISTERED, label: 'Other conversations', canCreate: false });
    }
    return {
      device: { id: deviceId, label: this.device?.label ?? deviceId, workspaces },
      sessions, presets: [], dshSessions: true, settings: await this.settings.read(),
    };
  }

  async action(body: Record<string, unknown>): Promise<object> {
    switch (body.type) {
      case 'create': {
        if (!isRecord(body.selection)) throw invalid('Choose a registered workspace');
        const workspace = text(body.selection.workspaceId);
        const created = record(await this.transport.dshSession({ op: 'create', workspace_id: workspace, request_id: randomBytes(16).toString('hex') }));
        return this.open(text(created.session_id), workspace);
      }
      case 'open': return this.open(text(body.sessionId));
      case 'sync': {
        if (typeof body.after !== 'number' || !Number.isSafeInteger(body.after) || body.after < -1) throw invalid('Invalid DSH history cursor');
        return { status: 'ok', view: await this.view(text(body.sessionId), body.after) };
      }
      case 'submit': {
        const sessionId = text(body.sessionId);
        const requestId = mutationId(body.requestId);
        const result = record(await this.transport.dshSession(
          { op: 'submit', session_id: sessionId, request_id: requestId, prompt: text(body.prompt) },
          text(body.submissionScope),
        ));
        // Only a native admission verdict resolves a browser submission record.
        if (result.accepted === false) {
          return { status: 'error', admission: 'rejected', message: 'DSH did not accept the instruction' };
        }
        if (result.accepted !== true) throw new GatewayError('execution_failed', 'DSH admission result is unavailable');
        return { status: 'ok', admission: 'accepted', view: { kind: 'dsh', events: [], running: true } };
      }
      default: throw invalid('Operation is unavailable for the remote DSH');
    }
  }

  failure(error: unknown): object {
    return {
      status: 'error', code: error instanceof GatewayError ? error.code : 'execution_failed',
      message: error instanceof Error ? error.message : 'Remote DSH request failed',
    };
  }

  private async open(sessionId: string, workspace?: string) {
    const submissionScope = dshSubmissionScope(await this.transport.connect());
    const { sessions, device } = await this.state();
    const session = sessions.find((item) => item.sessionId === sessionId)
      ?? (workspace === undefined ? undefined : summary(sessionId, device.id, workspace, 'New remote session', false));
    if (!session) throw new GatewayError('not_found', 'Remote DSH session no longer exists');
    const view = await this.view(sessionId, -1, submissionScope);
    return { status: 'ok', summary: session, view, permission: null,
      ...(submissionScope === undefined ? {} : { submissionScope }) };
  }

  private async view(sessionId: string, after: number, submissionScope?: string) {
    const value = record(await this.transport.dshSession({ op: 'read', session_id: sessionId, ...(after < 0 ? {} : { after }) }, submissionScope));
    const events = array(value.events);
    let expected = after;
    for (const event of events) {
      const entry = record(event);
      if (entry.seq !== ++expected || typeof entry.type !== 'string') throw invalid('Remote DSH sent an invalid event sequence');
    }
    if (value.cursor !== expected || typeof value.running !== 'boolean' || typeof value.more !== 'boolean') {
      throw invalid('Remote DSH sent an invalid history cursor');
    }
    return { kind: 'dsh', events, cursor: expected, running: value.running, more: value.more };
  }
}

function invalid(message: string): GatewayError { return new GatewayError('invalid_request', message); }

function mutationId(value: unknown): string {
  if (typeof value !== 'string'
    || !/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(value)) {
    throw invalid('Expected a stable DSH mutation request ID');
  }
  return value.replace(/-/g, '').toLowerCase();
}

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw invalid('Expected a DSH record');
  return value;
}

function array(value: unknown): JsonValue[] {
  if (!Array.isArray(value)) throw invalid('Expected a DSH array');
  return value as JsonValue[];
}

function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw invalid('Expected non-empty text');
  return value;
}

function summary(sessionId: string, deviceId: string, workspaceId: string, title: string, pending: boolean) {
  return { sessionId, deviceId, workspaceId, title, pending, confirmedCursor: 0 };
}
