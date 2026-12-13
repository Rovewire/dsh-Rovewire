/**
 * Server-side provider behind the lab's host-session panel (dsh2pi).
 *
 * This adapts {@link HostSessionRequester} to the same `/rovewire-connect`
 * state/action protocol the browser bundle already speaks. It returns a `view`
 * shaped for the client renderer (`kind: 'host'`) carrying durable rows plus the
 * ephemeral draft / running-tool overlay, so the browser can prove the host
 * session states without the native gateway stack.
 *
 * Every read is gated: a disabled or absent capability yields an explicit
 * `hostStatus` and never an empty session list.
 *
 * @module
 */

import type { HostAttachmentRef } from './gateway-transport.js';
import { GatewayError } from './gateway-wire.js';
import {
  HostSessionRequester,
  isTerminal,
  rejectedBeforeAdmission,
  type HostConversation,
  type HostConversationView,
  type HostUiStatus,
} from './host-session.js';
import type { ConversationView } from './conversation-view.js';
import type { RemoteUiSettingsController } from './remote-ui.js';
import type { PiStatusRegistry } from './gateway-status.js';

interface HostSessionRow {
  readonly sessionId: string;
  readonly deviceId: string;
  readonly workspaceId: string;
  readonly title: string;
  readonly pending: boolean;
  readonly messageCount: number;
}

interface HostTarget {
  readonly hostRef: string;
  readonly nativeSessionId: string;
  readonly workspaceId: string;
  readonly canRead: boolean;
  readonly canContinue: boolean;
  readonly title: string;
  mode: 'read' | 'continue';
}

/** The `view` the client renders for a host conversation. */
export interface HostUiView {
  readonly kind: 'host';
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly confirmedCursor: number;
  readonly running: boolean;
  readonly rows: ConversationView['rows'];
  readonly tasks: ConversationView['tasks'];
  readonly drafts: HostConversationView['drafts'];
  readonly runningTools: HostConversationView['runningTools'];
  readonly status: HostUiStatus;
}

function attachmentRef(value: unknown): HostAttachmentRef {
  if (typeof value !== 'object' || value === null) throw new GatewayError('invalid_request', 'Invalid attachment reference');
  const { sha256, bytes, media_type, name } = value as Partial<HostAttachmentRef>;
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256) || typeof bytes !== 'number'
    || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > 8 * 1024 * 1024
    || typeof media_type !== 'string' || typeof name !== 'string' || name.length > 240) {
    throw new GatewayError('invalid_request', 'Invalid attachment reference');
  }
  return { sha256, bytes, media_type, name };
}

function uiKey(hostRef: string, nativeSessionId: string): string {
  return hostRef + '::' + nativeSessionId;
}

/**
 * Minimal host profile for a new native session.
 *
 * Host sessions do not take a DSH permission preset: this is the Pi adapter's
 * `rovewire.agent-profile.v1` schema (spelled differently from the DSH
 * plugin's `roverire` preset schema, which must not leak here). Optional
 * fields are omitted so the adapter applies its documented defaults, and
 * `workspace_id` is included because the adapter re-validates it.
 */
function hostProfileJson(workspaceId: string): string {
  return JSON.stringify({ schema: 'rovewire.agent-profile.v1', workspace_id: workspaceId });
}

function isRunning(tasks: ConversationView['tasks'], drafts: number, tools: number): boolean {
  if (drafts > 0 || tools > 0) return true;
  return tasks.some((task) => !['completed', 'failed', 'cancelled', 'outcome_unknown'].includes(task.state));
}

/**
 * Action bridge for the host-session panel. One instance per plugin service.
 */
export class HostSessionRequesterUi {
  readonly #requester: HostSessionRequester;
  readonly #settings: RemoteUiSettingsController;
  readonly #piStatus: PiStatusRegistry | undefined;
  readonly #conversations = new Map<string, { conversation: HostConversation; target: HostTarget }>();
  readonly #targets = new Map<string, HostTarget>();
  readonly #reads = new WeakMap<HostConversation, Promise<HostUiView>>();
  #hostRef = 'host';

  constructor(requester: HostSessionRequester, settings: RemoteUiSettingsController, piStatus?: PiStatusRegistry) {
    this.#requester = requester;
    this.#settings = settings;
    this.#piStatus = piStatus;
  }

  async state(options?: { linkedOnly?: boolean }): Promise<Record<string, unknown> & {
    hostStatus: HostUiStatus;
    sessions: HostSessionRow[];
  }> {
    const [settings, catalog] = await Promise.all([this.#settings.read(), this.#requester.catalog({}, options)]);
    const status = catalog.status.kind === 'ready' && catalog.hosts.length === 0
      ? { kind: 'no_hosts' } as const : catalog.status;
    this.#piStatus?.record(status);
    if (status.kind !== 'ready') {
      return { device: null, presets: [], settings, hostSessions: true, hostStatus: status, sessions: [] };
    }
    this.#hostRef = catalog.hosts[0]?.hostRef ?? 'host';
    this.#targets.clear();
    const workspaces: Record<string, unknown>[] = [];
    const sessions: HostSessionRow[] = [];
    for (const group of catalog.groups) {
      workspaces.push({
        id: group.workspaceId, label: group.title,
        canRead: group.canRead, canContinue: group.canContinue, canCreate: group.canCreate,
      });
      for (const session of group.sessions) {
        const key = uiKey(session.hostRef, session.nativeSessionId);
        if (this.#targets.has(key)) continue;
        const mode = group.canContinue ? 'continue' : 'read';
        this.#targets.set(key, {
          hostRef: session.hostRef, nativeSessionId: session.nativeSessionId, workspaceId: session.workspaceId,
          canRead: group.canRead, canContinue: group.canContinue, title: session.title, mode,
        });
        sessions.push({
          sessionId: key, deviceId: session.hostRef, workspaceId: session.workspaceId,
          title: session.title || '未命名 Pi 会话', pending: session.busy, messageCount: session.messageCount,
        });
      }
    }
    return {
      device: { id: this.#hostRef, label: 'Pi 主机（本地实验）', workspaces },
      presets: [], settings, hostSessions: true, hostStatus: { kind: 'ready' }, sessions,
    };
  }

  async action(body: Record<string, unknown>): Promise<object> {
    switch (body.type) {
      case 'open': return this.#open(text(body.sessionId, 'sessionId'));
      case 'sync': return this.#sync(text(body.sessionId, 'sessionId'));
      case 'inputCandidates': {
        const entry = this.#conversations.get(text(body.sessionId, 'sessionId'));
        if (!entry) throw new GatewayError('not_found', 'Open the host session first');
        const kind = body.kind;
        if ((kind !== 'command' && kind !== 'file' && kind !== 'session') || typeof body.query !== 'string') {
          throw new GatewayError('invalid_request', 'Invalid host input search');
        }
        return { status: 'ok', candidates: await entry.conversation.inputCandidates(kind, body.query) };
      }
      case 'attachmentChunk': {
        const entry = this.#conversations.get(text(body.sessionId, 'sessionId'));
        if (!entry) return { status: 'error', code: 'not_found', message: 'Open the host session first' };
        const item = attachmentRef(body.attachment);
        const offset = body.offset;
        const data = body.data;
        if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset >= item.bytes
          || typeof data !== 'string' || !data || data.length > 21848) {
          return { status: 'error', code: 'invalid_request', message: 'Invalid attachment chunk' };
        }
        const nextOffset = await entry.conversation.uploadAttachmentChunk(item, offset, data, text(body.submissionScope, 'submissionScope'));
        return { status: 'ok', nextOffset };
      }
      case 'submit':
      case 'recoverTurn':
        return this.#turn(body, body.type === 'recoverTurn');
      case 'detail': return this.#detail(text(body.sessionId, 'sessionId'), number(body.cursor));
      case 'create': return this.#create(body.selection);
      default: throw new GatewayError('invalid_request', 'Operation is unavailable for host sessions');
    }
  }

  failure(error: unknown): object {
    return {
      status: 'error',
      code: error instanceof GatewayError ? error.code : 'execution_failed',
      message: error instanceof Error ? error.message : 'Host session request failed',
    };
  }

  async #open(key: string): Promise<object> {
    const target = this.#targets.get(key);
    if (target === undefined) return { status: 'error', code: 'not_found', message: 'Unknown host session' };
    const opened = await this.#requester.open({
      hostRef: target.hostRef, nativeSessionId: target.nativeSessionId,
      mode: target.mode, workspaceId: target.workspaceId,
    });
    if (opened.status.kind !== 'ready' || opened.conversation === undefined) {
      return statusResult(opened.status);
    }
    const conversation = opened.conversation;
    this.#conversations.set(key, { conversation, target: { ...target } });
    const view = await this.#read(conversation, key);
    return { status: 'ok', summary: this.#summary(key, target, view), view, submissionScope: await conversation.submissionScope() };
  }

  async #sync(key: string): Promise<object> {
    const entry = this.#conversations.get(key);
    if (entry === undefined) return { status: 'error', code: 'not_found', message: 'Open the host session first' };
    try {
      const view = await this.#read(entry.conversation, key);
      return { status: 'ok', view };
    } catch (error) {
      return this.#failureFor(error);
    }
  }

  async #turn(body: Record<string, unknown>, recover: boolean): Promise<object> {
    const key = text(body.sessionId, 'sessionId');
    const requestId = text(body.requestId, 'requestId');
    const submissionScope = text(body.submissionScope, 'submissionScope');
    const entry = this.#conversations.get(key);
    if (entry === undefined) return { status: 'error', code: 'not_found', message: 'Open the host session first' };
    if (!recover && entry.conversation.mode !== 'continue') {
      return { status: 'error', code: 'grant_denied', message: 'This host session is read-only.', settled: true };
    }
    let outcome;
    try {
      outcome = recover
        ? await entry.conversation.recoverTurn(requestId, submissionScope)
        : await entry.conversation.submit(text(body.prompt, 'prompt'), {
          requestId, submissionScope, admitOnly: true,
          ...(body.attachments === undefined ? {} : { attachments: this.#attachmentManifest(body.attachments) }),
        });
    } catch (error) {
      return { ...this.#failureFor(error), settled: !recover && rejectedBeforeAdmission(error) };
    }
    if (outcome === null) {
      return { status: 'error', code: 'not_found', receiptMissing: true, message: 'The Gateway has no receipt for this request yet.' };
    }
    const { state, task_id: taskId } = outcome;
    const settled = isTerminal(state);
    if (state === 'outcome_unknown' || state === 'failed' || state === 'cancelled') {
      return { status: 'error', code: state, message: 'Host turn status: ' + state, settled };
    }
    // A failed projection must not hide the authoritative turn receipt.
    const view = settled ? await this.#read(entry.conversation, key).catch(() => undefined) : undefined;
    return { status: 'ok', view, settled, taskId, turnState: state };
  }

  #attachmentManifest(value: unknown): HostAttachmentRef[] {
    if (!Array.isArray(value) || value.length === 0 || value.length > 8) {
      throw new GatewayError('invalid_request', 'Invalid attachment manifest');
    }
    return value.map(attachmentRef);
  }

  async #detail(key: string, cursor: number): Promise<object> {
    const entry = this.#conversations.get(key);
    if (entry === undefined) return { status: 'error', code: 'not_found', message: 'Open the host session first' };
    try {
      return { status: 'ok', detail: await entry.conversation.expandDetail(cursor) };
    } catch (error) {
      return this.#failureFor(error);
    }
  }

  async #create(selection: unknown): Promise<object> {
    if (typeof selection !== 'object' || selection === null) {
      return { status: 'error', code: 'invalid_input', message: 'Select a workspace' };
    }
    const workspaceId = (selection as { workspaceId?: unknown }).workspaceId;
    if (typeof workspaceId !== 'string') {
      return { status: 'error', code: 'invalid_input', message: 'Select a workspace' };
    }
    const created = await this.#requester.create({
      hostRef: this.#hostRef, workspaceId, profileJson: hostProfileJson(workspaceId),
    });
    if (created.status.kind !== 'ready' || created.conversation === undefined || created.detail === undefined) {
      return statusResult(created.status);
    }
    const nativeSessionId = created.detail.nativeSessionId;
    const key = uiKey(this.#hostRef, nativeSessionId);
    const target: HostTarget = {
      hostRef: this.#hostRef, nativeSessionId, workspaceId, canRead: true, canContinue: true,
      title: '新的 Pi 会话', mode: 'continue',
    };
    this.#targets.set(key, target);
    this.#conversations.set(key, { conversation: created.conversation, target });
    const view = await this.#read(created.conversation, key);
    return { status: 'ok', summary: this.#summary(key, target, view), view, submissionScope: await created.conversation.submissionScope() };
  }

  async #read(conversation: HostConversation, key: string): Promise<HostUiView> {
    const pending = this.#reads.get(conversation);
    if (pending !== undefined) return pending;
    const reading = this.#readView(conversation, key);
    this.#reads.set(conversation, reading);
    try {
      return await reading;
    } finally {
      this.#reads.delete(conversation);
    }
  }

  async #readView(conversation: HostConversation, key: string): Promise<HostUiView> {
    await conversation.refresh({ reconnect: false });
    const view = await conversation.pollLive();
    return {
      kind: 'host',
      sessionId: key,
      workspaceId: conversation.workspaceId,
      confirmedCursor: view.durable.confirmedCursor,
      running: isRunning(view.durable.tasks, view.drafts.length, view.runningTools.length),
      rows: view.durable.rows.map((row) => row.kind === 'user' ? {
        ...row,
        text: row.text.replace(/\[rovewire-ref:(?:file|session):([^\]\s]+)\]/g, (token, id: string) => {
          try {
            return '@' + decodeURIComponent(id);
          } catch {
            return token;
          }
        }),
      } : row),
      tasks: view.durable.tasks,
      drafts: view.drafts,
      runningTools: view.runningTools,
      status: view.status,
    };
  }

  #summary(key: string, target: HostTarget, view: HostUiView): Record<string, unknown> {
    return {
      sessionId: key, deviceId: target.hostRef, workspaceId: target.workspaceId,
      title: target.title || 'Pi 会话', pending: view.running,
      messageCount: view.rows.filter((row) => row.kind === 'user' || row.kind === 'agent').length,
    };
  }

  #failureFor(error: unknown): object {
    const code = error instanceof GatewayError ? error.code
      : (typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code : 'execution_failed');
    return { status: 'error', code, message: error instanceof Error ? error.message : String(error) };
  }
}

function statusResult(status: HostUiStatus): object {
  if (status.kind === 'grant_denied') return { status: 'error', code: 'grant_denied', message: 'No authority for this host action' };
  if (status.kind === 'session_busy') return { status: 'error', code: 'session_busy', message: 'The Pi session is busy' };
  if (status.kind === 'disabled') return { status: 'error', code: 'unsupported_capability', message: 'The Pi host is disabled' };
  if (status.kind === 'unsupported_operation') return { status: 'error', code: 'unsupported_capability', message: 'The host does not support this operation' };
  if (status.kind === 'unavailable') return { status: 'error', code: 'unsupported_capability', message: 'Host sessions are unavailable' };
  if (status.kind === 'no_hosts') return { status: 'error', code: 'unsupported_capability', message: 'No Pi host is configured' };
  if (status.kind === 'outcome_unknown') return { status: 'error', code: 'outcome_unknown', message: 'The outcome is unknown' };
  if (status.kind === 'error') return { status: 'error', code: status.code, message: status.message };
  return { status: 'error', code: 'execution_failed', message: 'The host action did not complete' };
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new GatewayError('invalid_request', field + ' is required');
  return value;
}

function number(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new GatewayError('invalid_request', 'cursor is required');
  return value;
}
