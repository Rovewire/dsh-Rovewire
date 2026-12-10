import { randomUUID } from 'node:crypto';
import { GatewayError } from './gateway-wire.js';
import { dshSubmissionScope, type GatewayTransport } from './gateway-transport.js';
import { isRecord, type JsonValue } from './json.js';
import type { RemoteUiSettingsController } from './remote-ui.js';
import type { RemoteDevice } from './workspace-policy.js';

const HOST = 'dsh:local';

/** Device session access uses the peer's current DSH catalog and event log. */
export class DshRequesterUi {
  constructor(
    private readonly transport: GatewayTransport,
    private readonly device: RemoteDevice | undefined,
    private readonly settings: RemoteUiSettingsController,
  ) {}

  async state() {
    const deviceId = this.device?.id ?? 'dsh-peer';
    const data = await this.transport.hostCatalog({ hostRefs: [HOST] });
    const workspaces = data.workspaces.map((workspace) => ({
      id: workspace.workspaceId, label: workspace.title, canCreate: workspace.canCreate,
    }));
    const sessions = data.sessions.map((session) => summary(
      session.nativeSessionId, deviceId, session.workspaceId, session.title, session.busy,
    ));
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
        const created = await this.transport.hostCreateSession({
          hostRef: HOST, workspaceId: workspace, requestId: randomUUID(),
          profileJson: JSON.stringify({ schema: 'rovewire.agent-profile.v1', workspace_id: workspace }),
        });
        return this.open(created.nativeSessionId, workspace);
      }
      case 'open': return this.open(text(body.sessionId));
      case 'sync': {
        if (typeof body.after !== 'number' || !Number.isSafeInteger(body.after) || body.after < -1) throw invalid('Invalid DSH history cursor');
        return { status: 'ok', view: await this.view(text(body.sessionId), body.after) };
      }
      case 'submit': {
        const sessionId = text(body.sessionId);
        const requestId = mutationId(body.requestId);
        const accepted = await this.transport.hostAdmit(
          { hostRef: HOST, nativeSessionId: sessionId, requestId, prompt: text(body.prompt) },
          text(body.submissionScope),
        );
        // Only a native admission verdict resolves a browser submission record.
        if (!accepted) {
          return { status: 'error', admission: 'rejected', message: 'DSH did not accept the instruction' };
        }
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
    if (workspace === undefined) {
      await this.transport.hostBind({
        hostRef: HOST, nativeSessionId: sessionId, requestId: randomUUID(), mode: 'continue',
      });
    }
    const view = await this.view(sessionId, -1, submissionScope);
    return { status: 'ok', summary: session, view, permission: null,
      ...(submissionScope === undefined ? {} : { submissionScope }) };
  }

  private async view(sessionId: string, after: number, submissionScope?: string) {
    const page = await this.transport.hostRead({
      hostRef: HOST, nativeSessionId: sessionId, ...(after < 0 ? {} : { after }),
    }, submissionScope);
    const events: JsonValue[] = [];
    for (const segment of page.segments) {
      if (segment.kind !== 'dsh.presentation.event') continue;
      const entry = segment.payload;
      if (!isRecord(entry) || typeof entry.seq !== 'number' || !Number.isSafeInteger(entry.seq)
          || entry.seq < 0 || typeof entry.type !== 'string') {
        throw invalid('Remote DSH sent an invalid event sequence');
      }
      // The native event sequence and the extensible presentation cursor
      // can diverge once the stream contains additional segment kinds.
      events.push({ ...(segment.payload as Record<string, JsonValue>), seq: segment.cursor });
    }
    return { kind: 'dsh', events, cursor: page.cursor, running: page.running, more: page.more };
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

function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw invalid('Expected non-empty text');
  return value;
}

function summary(sessionId: string, deviceId: string, workspaceId: string, title: string, pending: boolean) {
  return { sessionId, deviceId, workspaceId, title, pending, confirmedCursor: 0 };
}
