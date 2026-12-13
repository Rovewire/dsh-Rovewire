import type { GatewayCallOptions, GatewaySessionInfo, HostAttachmentRef } from './gateway-transport.js';
import { dshSubmissionScope } from './gateway-transport.js';
/**
 * Requester-side host sessions (optional `host_session_v1`, dsh2pi).
 *
 * This module turns gated Gateway operations into three distinct
 * authority classes the frozen wiring contract requires (read, continue,
 * create) and reconciles ephemeral `host_live` frames against the durable
 * Session Log. It owns no Gateway framing: it drives the real
 * `GatewayTransport` (or any object with the same method surface) and a
 * `SessionReplica` for the durable suffix.
 *
 * Design constraints from docs/design/dsh2pi-host-session-wiring.md:
 *
 * - The capability is optional. When the negotiated selection omits it the
 *   requester reports "host sessions unavailable" and never calls a gated
 *   operation; `hosts: []` is a different state (available with zero hosts).
 * - `can_read`, `can_continue`, and `can_create` are independent authorities.
 *   Continuing an existing session works when creation is denied, and creation
 *   is refused when only continuation is granted.
 * - New host sessions never go through `create_session`; they use
 *   `host_create_session` with an explicit `host_ref`.
 * - `host_live` frames are attempt-scoped drafts / running tool rows correlated
 *   by `attempt_id` and `tool_call_id`. The durable final supersedes the draft,
 *   a late transient is dropped, and reconnect pulls the durable suffix with
 *   `events_after` from the saved cursor.
 *
 * @module
 */

import { randomUUID } from 'node:crypto';
import { isGatewayError, GatewayError, type HostBindResult, type HostCancelResult,
  type HostCatalogResult, type HostCatalogSession, type HostCreatedSession, type HostDescription,
  type HostDescribeResult, type HostLiveFrame, type HostLiveResult, type TurnOutcome,
  type LookupResult } from './gateway-wire.js';
import { GATEWAY_CAPABILITY_HOST_SESSION } from './gateway-wire.js';
import type { JsonValue } from './json.js';
import { detailId, presentConversation, type ConversationView } from './conversation-view.js';
import { ReplicaError, hasMore, type DetailView, type PullReport, type SessionReplica } from './session-replica.js';

/** Hard stop for one bounded import; the adapter pages 64 entries at a time. */
export const MAX_IMPORT_PAGES = 4096;
/** Hard stop for one live pull loop. */
export const MAX_LIVE_PAGES = 64;

import type { HostInputCandidate, HostInputKind } from './gateway-wire.js';

/** The transport surface host sessions need; `GatewayTransport` satisfies it. */
export interface HostSessionTransport {
  readonly session?: GatewaySessionInfo | undefined;
  connect(options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<{ readonly capabilities: readonly string[]; readonly identity?: string | undefined; readonly address?: string | undefined }>;
  hostDescribe(options?: GatewayCallOptions): Promise<HostDescribeResult>;
  hostCatalog(
    input?: { hostRefs?: readonly string[]; workspaceIds?: readonly string[] },
    options?: GatewayCallOptions,
  ): Promise<HostCatalogResult>;
  hostBind(
    input: {
      requestId: string; hostRef: string; nativeSessionId: string; mode: 'read' | 'continue';
      importAfter?: string; maxEntries?: number;
    },
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<HostBindResult>;
  hostCreateSession(
    input: { requestId: string; hostRef: string; workspaceId: string; profileJson: string },
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<HostCreatedSession>;
  hostInputCandidates?(
    sessionId: string, kind: HostInputKind, query: string,
  ): Promise<HostInputCandidate[]>;
  hostLive(
    input: { sessionId: string; afterLiveCheckpoint?: string; maxFrames?: number },
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<HostLiveResult>;
  hostCancel(
    input: { sessionId: string; attemptId: string; requestId: string },
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<HostCancelResult>;
  uploadAttachmentChunk?(
    input: { sessionId: string; attachment: HostAttachmentRef; offset: number; data: string },
    options?: { signal?: AbortSignal; timeoutMs?: number; submissionScope?: string },
  ): Promise<number>;
  submitTurn(
    input: { requestId: string; sessionId: string; prompt: string; attachments?: readonly HostAttachmentRef[] },
    options?: { signal?: AbortSignal; timeoutMs?: number; submissionScope?: string; admitOnly?: boolean },
  ): Promise<TurnOutcome>;
  lookup(
    input: { requestId: string },
    options?: { signal?: AbortSignal; timeoutMs?: number; submissionScope?: string },
  ): Promise<LookupResult>;
}

/**
 * Distinct UI states the contract requires. Every failure that must not become
 * "no sessions" has its own kind, so a disabled or unknown host never renders
 * as an empty list.
 */
export type HostUiStatus =
  | { readonly kind: 'ready' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'no_hosts' }
  | { readonly kind: 'disabled'; readonly hostRef: string }
  | { readonly kind: 'unsupported_operation'; readonly operation: string }
  | { readonly kind: 'grant_denied' }
  | { readonly kind: 'session_busy'; readonly sessionId?: string }
  | { readonly kind: 'outcome_unknown'; readonly sessionId?: string }
  | { readonly kind: 'error'; readonly code: string; readonly message: string };

/** Result of a describe call. `hosts: []` means available with zero hosts. */
export interface HostDescribeState {
  readonly status: HostUiStatus;
  readonly hosts: readonly HostDescription[];
}

/** One workspace group in the catalog projection. */
export interface HostCatalogGroup {
  readonly workspaceId: string;
  readonly title: string;
  readonly canRead: boolean;
  readonly canContinue: boolean;
  readonly canCreate: boolean;
  readonly sessions: readonly HostCatalogSession[];
}

/** Result of a catalog call. */
export interface HostCatalogState {
  readonly status: HostUiStatus;
  readonly hosts: readonly HostDescription[];
  readonly groups: readonly HostCatalogGroup[];
}

/** One attempt-scoped text draft produced by `host_live`. */
export interface HostLiveDraft {
  readonly attemptId: string;
  readonly kind: 'agent' | 'reasoning';
  readonly text: string;
}

/** One running (unproven) tool row produced by `host_live`. */
export interface HostRunningTool {
  readonly toolCallId: string;
  readonly attemptId: string;
  readonly status: 'running';
  readonly summary: string;
}

/** Durable rows plus the ephemeral overlay for one host conversation. */
export interface HostConversationView {
  readonly status: HostUiStatus;
  readonly sessionId: string;
  readonly durable: ConversationView;
  readonly drafts: readonly HostLiveDraft[];
  readonly runningTools: readonly HostRunningTool[];
}

/** Unregistered sessions stay grouped under a stable, path-free id. */
export const UNREGISTERED_WORKSPACE = '__unregistered';

/** Underlying peer code for a Gateway or replica failure. */
export function hostFailureCode(error: unknown): string | undefined {
  if (isGatewayError(error)) return error.code;
  if (error instanceof ReplicaError) {
    const cause = (error as { cause?: unknown }).cause;
    if (isGatewayError(cause)) return cause.code;
    return error.code;
  }
  if (typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code;
  }
  return undefined;
}

/** Map any failure onto one of the required distinct UI states. */
export function hostStatusForError(error: unknown, context: { operation?: string; sessionId?: string } = {}): HostUiStatus {
  const code = hostFailureCode(error);
  const message = error instanceof Error ? error.message : String(error);
  switch (code) {
    case 'unsupported_capability':
      return { kind: 'unsupported_operation', operation: context.operation ?? 'host_session' };
    case 'grant_denied':
    case 'revoked':
    case 'authentication':
      return { kind: 'grant_denied' };
    case 'session_busy':
    case 'busy':
      return { kind: 'session_busy', ...(context.sessionId === undefined ? {} : { sessionId: context.sessionId }) };
    case 'outcome_unknown':
      return { kind: 'outcome_unknown', ...(context.sessionId === undefined ? {} : { sessionId: context.sessionId }) };
    default:
      return { kind: 'error', code: code ?? 'error', message };
  }
}

/** Build the empty durable view for a session this replica has not seen. */
function emptyView(sessionId: string): ConversationView {
  void sessionId;
  return presentConversation(null);
}

/** Options for the requester. `enabled` mirrors the plugin config gate. */
export interface HostSessionOptions {
  readonly enabled?: boolean;
  /** Override for tests; the adapter default is 64 entries / page. */
  readonly maxImportEntries?: number;
}

/**
 * One bound host conversation: durable history plus a live overlay.
 *
 * The durable side is the existing Session Replica (events_after from the saved
 * cursor, dedup, verified detail). The transient side is an attempt-scoped
 * draft and a set of running tool rows that are always superseded by the
 * durable record and never become a second message or tool result.
 */
export class HostConversation {
  readonly sessionId: string;
  readonly mode: 'read' | 'continue';
  readonly workspaceId: string;
  /** True only when a read grant let history import (or a new session exists). */
  readonly canRead: boolean;
  readonly #transport: HostSessionTransport;
  readonly #replica: SessionReplica;
  readonly #drafts = new Map<string, Map<HostLiveDraft['kind'], string>>();
  readonly #admissionSupported: boolean;
  readonly #tools = new Map<string, HostRunningTool>();
  readonly #settledAttempts = new Set<string>();
  readonly #durableToolCalls = new Set<string>();
  #afterLiveCheckpoint: string | undefined;
  #liveSupported: boolean;
  #pending: { requestId: string } | undefined;

  constructor(init: {
    sessionId: string;
    mode: 'read' | 'continue';
    workspaceId: string;
    canRead: boolean;
    liveSupported: boolean;
    admissionSupported?: boolean;
    transport: HostSessionTransport;
    replica: SessionReplica;
  }) {
    this.sessionId = init.sessionId;
    this.mode = init.mode;
    this.workspaceId = init.workspaceId;
    this.canRead = init.canRead;
    this.#liveSupported = init.liveSupported;
    this.#admissionSupported = init.admissionSupported === true;
    this.#transport = init.transport;
    this.#replica = init.replica;
  }

  /** True once a durable terminal has superseded the transient draft. */
  get liveSupported(): boolean {
    return this.#liveSupported;
  }

  /** Read durable rows plus the current ephemeral overlay. */
  async read(): Promise<HostConversationView> {
    const durable = await this.#durable();
    await this.#reconcile(durable);
    return {
      status: { kind: 'ready' },
      sessionId: this.sessionId,
      durable,
      drafts: this.#draftsForView(),
      runningTools: [...this.#tools.values()].filter((tool) => !this.#superseded(tool)),
    };
  }

  /**
   * Reconnect: discard every transient frame, then pull the durable suffix from
   * the saved cursor with `events_after`. No duplicate final, no duplicate tool
   * result, and no request to replay transient frames.
   */
  async refresh({ reconnect = true } = {}): Promise<PullReport> {
    if (reconnect) this.#discardTransient();
    try {
      return await this.#replica.pull(this.sessionId);
    } catch (error) {
      if (error instanceof ReplicaError && error.code === 'stale_cursor') {
        this.#discardTransient();
        return await this.#replica.recoverSnapshot(this.sessionId);
      }
      throw error;
    }
  }

  /** One ephemeral live poll, reconciled against durable state first. */
  async pollLive(options: { maxFrames?: number } = {}): Promise<HostConversationView> {
    const durable = await this.#durable();
    await this.#reconcile(durable);
    if (!this.#liveSupported || !this.canRead) {
      return {
        status: { kind: 'ready' }, sessionId: this.sessionId, durable,
        drafts: this.#draftsForView(), runningTools: [...this.#tools.values()].filter((t) => !this.#superseded(t)),
      };
    }
    let after = this.#afterLiveCheckpoint;
    for (let page = 0; page < MAX_LIVE_PAGES; page += 1) {
      let result: HostLiveResult;
      try {
        result = await this.#transport.hostLive({
          sessionId: this.sessionId,
          ...(after === undefined ? {} : { afterLiveCheckpoint: after }),
          ...(options.maxFrames === undefined ? {} : { maxFrames: options.maxFrames }),
        });
      } catch (error) {
        // A host without a live primitive degrades to final-only; it never fails the turn.
        if (hostFailureCode(error) === 'unsupported_capability') {
          this.#liveSupported = false;
          break;
        }
        throw error;
      }
      this.#applyFrames(result.frames);
      if (result.nextLiveCheckpoint !== undefined) {
        after = result.nextLiveCheckpoint;
        this.#afterLiveCheckpoint = after;
      }
      if (!result.hasMore || result.nextLiveCheckpoint === undefined) break;
    }
    return {
      status: { kind: 'ready' }, sessionId: this.sessionId, durable,
      drafts: this.#draftsForView(), runningTools: [...this.#tools.values()].filter((t) => !this.#superseded(t)),
    };
  }

  /**
   * Submit one instruction. A single call only: a busy session is
   * `session_busy` with no retry loop and no double send. Retrying a lost reply
   * reuses the same request id (`options.requestId`) so it resolves the original
   * admission; a deliberate second send omits it and gets a new id.
   */
  async submissionScope(): Promise<string | undefined> {
    return dshSubmissionScope(await this.#transport.connect());
  }

  inputCandidates(kind: HostInputKind, query: string): Promise<HostInputCandidate[]> {
    if (this.mode !== 'continue' || !this.canRead) {
      throw new GatewayError('grant_denied', 'Host input discovery requires read and continue access');
    }
    if (!this.#transport.hostInputCandidates) {
      throw new GatewayError('unsupported_capability', 'Host input discovery is unavailable');
    }
    return this.#transport.hostInputCandidates(this.sessionId, kind, query);
  }

  async uploadAttachmentChunk(attachment: HostAttachmentRef, offset: number, data: string, submissionScope: string): Promise<number> {
    if (this.mode !== 'continue' || !this.#transport.uploadAttachmentChunk) {
      throw new GatewayError('unsupported_capability', 'This host session cannot receive attachments');
    }
    return this.#transport.uploadAttachmentChunk({ sessionId: this.sessionId, attachment, offset, data }, {
      submissionScope, timeoutMs: 8_000, signal: AbortSignal.timeout(8_000),
    });
  }

  async submit(prompt: string, options: { requestId?: string; submissionScope?: string; admitOnly?: boolean; attachments?: readonly HostAttachmentRef[] } = {}): Promise<TurnOutcome> {
    if (!prompt.trim()) throw new GatewayError('invalid_request', 'Enter an instruction');
    const requestId = options.requestId ?? randomUUID();
    const previous = this.#pending;
    const pending = { requestId };
    this.#pending = pending;
    const wire = {
      ...(options.submissionScope === undefined ? {} : { submissionScope: options.submissionScope }),
      ...(options.admitOnly && this.#admissionSupported ? { admitOnly: true } : {}),
    };
    try {
      const outcome = await this.#transport.submitTurn({
        requestId, sessionId: this.sessionId, prompt,
        ...(options.attachments?.length ? { attachments: options.attachments } : {}),
      }, wire);
      if (this.#pending === pending && previous?.requestId !== requestId && outcome.state === 'running') {
        // The adapter may have restarted since the last turn. Its checkpoint
        // belongs to the live feed, while the durable attempt IDs survive.
        this.#discardTransient();
      }
      if (this.#pending === pending && isTerminal(outcome.state)) this.#pending = undefined;
      return outcome;
    } catch (error) {
      if (this.#pending === pending && rejectedBeforeAdmission(error)) this.#pending = previous;
      throw error;
    }
  }

  /** Resolve a lost submit reply by request id; never re-executes. */
  async recoverTurn(requestId = this.#pending?.requestId, submissionScope?: string): Promise<TurnOutcome | null> {
    if (requestId === undefined) return null;
    const pending = this.#pending;
    const wire = submissionScope === undefined ? undefined : { submissionScope };
    const result = await this.#transport.lookup({ requestId }, wire);
    if (result.kind === 'not_found') return null;
    if (result.kind !== 'task' || result.record?.session_id !== this.sessionId || result.record.request_id !== requestId) {
      throw new GatewayError('invalid_request', 'Turn lookup did not match the pending request');
    }
    const record = result.record;
    const state = String(record.state ?? record.outcome ?? '');
    if (this.#pending === pending && pending?.requestId === requestId && isTerminal(state)) this.#pending = undefined;
    return {
      task_id: String(record.task_id ?? ''),
      attempt_id: typeof record.attempt_id === 'string' ? record.attempt_id : null,
      state,
    };
  }

  /** Cancel one matching attempt; requires host abort evidence. */
  async cancel(attemptId: string, options: { requestId?: string } = {}): Promise<HostCancelResult> {
    return await this.#transport.hostCancel({
      sessionId: this.sessionId,
      attemptId,
      requestId: options.requestId ?? randomUUID(),
    });
  }

  /** Expand one tool/artifact detail through the authorized, digest-verified path. */
  async expandDetail(cursor: number): Promise<DetailView> {
    const state = await this.#replica.read(this.sessionId);
    const id = detailId(state?.entries.find((entry) => entry.session_cursor === cursor));
    if (id === undefined) throw new ReplicaError('invalid_input', 'This row has no detail');
    const pin = id.startsWith('sha256/') ? { sha256: id.slice('sha256/'.length) } : {};
    return await this.#replica.detail(this.sessionId, { id, ...pin });
  }

  // ------------------------------------------------------------- internals

  async #durable(): Promise<ConversationView> {
    const state = await this.#replica.read(this.sessionId);
    return state === null ? emptyView(this.sessionId) : presentConversation(state);
  }

  #discardTransient(): void {
    this.#drafts.clear();
    this.#tools.clear();
    this.#settledAttempts.clear();
    this.#durableToolCalls.clear();
    this.#afterLiveCheckpoint = undefined;
  }

  /** Fold durable terminal records so late transients are dropped. */
  async #reconcile(durable: ConversationView): Promise<void> {
    void durable;
    const state = await this.#replica.read(this.sessionId);
    for (const entry of state?.entries ?? []) {
      if (entry.attempt_id !== undefined && (entry.event_kind === 'agent_output'
          || (entry.event_kind === 'attempt_state' && isRecordLike(entry.payload)
            && typeof entry.payload.outcome === 'string' && isTerminal(entry.payload.outcome)))) {
        this.#clearAttempt(entry.attempt_id);
      }
      if (entry.event_kind === 'tool_call') {
        const payload = entry.payload;
        const toolCallId = isRecordLike(payload) && typeof payload.tool_call_id === 'string'
          ? payload.tool_call_id : undefined;
        if (entry.attempt_id !== undefined && toolCallId !== undefined
            && isRecordLike(payload) && payload.status !== 'running') {
          const key = JSON.stringify([entry.attempt_id, toolCallId]);
          this.#durableToolCalls.add(key);
          this.#tools.delete(key);
        }
      }
    }
  }

  #applyFrames(frames: readonly HostLiveFrame[]): void {
    for (const frame of frames) {
      if (!frame.attemptId || this.#settledAttempts.has(frame.attemptId)) continue; // durable final already won
      const toolKey = frame.toolCallId === undefined ? undefined : JSON.stringify([frame.attemptId, frame.toolCallId]);
      if (toolKey !== undefined && this.#durableToolCalls.has(toolKey)) continue;
      switch (frame.kind) {
        case 'text_delta':
        case 'thinking_delta': {
          if (typeof frame.text !== 'string' || frame.text.length === 0) break;
          const kind: 'agent' | 'reasoning' = frame.kind === 'thinking_delta' ? 'reasoning' : 'agent';
          const draft = this.#drafts.get(frame.attemptId) ?? new Map<HostLiveDraft['kind'], string>();
          draft.set(kind, (draft.get(kind) ?? '') + frame.text);
          this.#drafts.set(frame.attemptId, draft);
          break;
        }
        case 'tool_started':
        case 'tool_updated': {
          if (toolKey === undefined || frame.toolCallId === undefined) break;
          const existing = this.#tools.get(toolKey);
          this.#tools.set(toolKey, {
            toolCallId: frame.toolCallId,
            attemptId: frame.attemptId,
            status: 'running',
            summary: frame.text ?? existing?.summary ?? 'Tool running',
          });
          break;
        }
        case 'tool_finished':
          if (toolKey !== undefined) this.#tools.delete(toolKey);
          break;
        case 'run_settled':
          this.#clearAttempt(frame.attemptId);
          break;
        default:
          break;
      }
    }
  }

  #draftsForView(): readonly HostLiveDraft[] {
    const drafts: HostLiveDraft[] = [];
    for (const [attemptId, draft] of this.#drafts) {
      for (const [kind, text] of draft) drafts.push({ attemptId, kind, text });
    }
    return drafts;
  }

  #superseded(tool: HostRunningTool): boolean {
    return this.#settledAttempts.has(tool.attemptId);
  }

  #clearAttempt(attemptId: string): void {
    this.#settledAttempts.add(attemptId);
    this.#drafts.delete(attemptId);
    for (const [id, tool] of this.#tools) {
      if (tool.attemptId === attemptId) this.#tools.delete(id);
    }
  }
}

function isRecordLike(value: unknown): value is Record<string, JsonValue> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isTerminal(state: string): boolean {
  return state === 'completed' || state === 'failed' || state === 'cancelled' || state === 'outcome_unknown';
}

/** Failures that prove the submit never dispatched, so no reply is owed. */
export function rejectedBeforeAdmission(error: unknown): boolean {
  const code = hostFailureCode(error);
  return code === 'session_busy' || code === 'busy' || code === 'grant_denied' || code === 'revoked'
    || code === 'authentication' || code === 'unsupported_capability' || code === 'ingress_rejected'
    || code === 'invalid_request' || code === 'closed' || code === 'backpressure' || code === 'payload_too_large';
}

/** Result of an open/create attempt: a distinct status and, on success, the conversation. */
export interface HostOperationResult<T> {
  readonly status: HostUiStatus;
  readonly conversation?: HostConversation;
  readonly detail?: T;
}

/**
 * Discovery, catalog, and bind/create controller for host sessions.
 *
 * The controller never calls a gated operation when the capability was not
 * negotiated, and it never falls back from `host_create_session` to
 * `create_session`.
 */
export class HostSessionRequester {
  readonly #transport: HostSessionTransport;
  readonly #replica: SessionReplica;
  readonly #enabled: boolean;
  readonly #maxImportEntries: number | undefined;

  constructor(transport: HostSessionTransport, replica: SessionReplica, options: HostSessionOptions = {}) {
    this.#transport = transport;
    this.#replica = replica;
    this.#enabled = options.enabled ?? true;
    this.#maxImportEntries = options.maxImportEntries;
  }

  /** True when the negotiated link actually selected host_session_v1. */
  async capabilityNegotiated(): Promise<boolean> {
    if (!this.#enabled) return false;
    const session = await this.#transport.connect();
    return session.capabilities.includes(GATEWAY_CAPABILITY_HOST_SESSION);
  }

  /** host_describe, gated on both the config flag and the negotiated selection. */
  async describe(options?: Pick<GatewayCallOptions, 'linkedSession'>): Promise<HostDescribeState> {
    if (!this.#enabled) return { status: { kind: 'unavailable' }, hosts: [] };
    try {
      const negotiated = options?.linkedSession ?? await this.#transport.connect();
      if (!negotiated.capabilities.includes(GATEWAY_CAPABILITY_HOST_SESSION)) {
        return { status: { kind: 'unavailable' }, hosts: [] };
      }
      const result = await this.#transport.hostDescribe(options);
      const status: HostUiStatus = result.hosts.length === 0 ? { kind: 'no_hosts' } : { kind: 'ready' };
      return { status, hosts: result.hosts };
    } catch (error) {
      if (hostFailureCode(error) === 'unsupported_capability') {
        return { status: { kind: 'unavailable' }, hosts: [] };
      }
      return { status: hostStatusForError(error, { operation: 'host_describe' }), hosts: [] };
    }
  }

  /** host_catalog, grouped by workspace and never rendered as an empty list when gated off. */
  async catalog(
    input: { hostRefs?: readonly string[]; workspaceIds?: readonly string[] } = {},
    options?: { linkedOnly?: boolean },
  ): Promise<HostCatalogState> {
    const linkedSession = options?.linkedOnly ? this.#transport.session : undefined;
    if (options?.linkedOnly && !linkedSession) {
      return { status: { kind: 'unavailable' }, hosts: [], groups: [] };
    }
    const read = linkedSession ? { linkedSession } : undefined;
    const described = await this.describe(read);
    if (described.status.kind === 'unavailable') {
      return { status: described.status, hosts: [], groups: [] };
    }
    if (described.status.kind !== 'ready' && described.status.kind !== 'no_hosts') {
      return { status: described.status, hosts: described.hosts, groups: [] };
    }
    try {
      const result = await this.#transport.hostCatalog(input, read);
      return { status: { kind: 'ready' }, hosts: described.hosts, groups: groupCatalog(result) };
    } catch (error) {
      return { status: hostStatusForError(error, { operation: 'host_catalog' }), hosts: described.hosts, groups: [] };
    }
  }

  /**
   * Open (bind) an existing native session with a bounded import, honouring
   * read versus continue authority. Returns a distinct status on denial.
   */
  async open(input: {
    hostRef: string;
    nativeSessionId: string;
    mode: 'read' | 'continue';
    workspaceId: string;
    requestId?: string;
    importAfter?: string;
  }): Promise<HostOperationResult<HostBindResult>> {
    const gate = await this.#gateHost(input.hostRef);
    if (gate.status.kind !== 'ready') return { status: gate.status };
    const requestId = input.requestId ?? randomUUID();
    let importAfter = input.importAfter;
    let last: HostBindResult | undefined;
    for (let page = 0; page < MAX_IMPORT_PAGES; page += 1) {
      try {
        last = await this.#transport.hostBind({
          requestId,
          hostRef: input.hostRef,
          nativeSessionId: input.nativeSessionId,
          mode: input.mode,
          ...(importAfter === undefined ? {} : { importAfter }),
          ...(this.#maxImportEntries === undefined ? {} : { maxEntries: this.#maxImportEntries }),
        });
      } catch (error) {
        return { status: hostStatusForError(error, { operation: 'host_bind' }) };
      }
      if (last.import === undefined || !last.import.hasMore) break;
      const next = last.import.nextImportAfter;
      if (next === undefined) {
        return { status: { kind: 'error', code: 'invalid_request', message: 'host_bind reported has_more without a resume token' } };
      }
      if (next === importAfter) {
        return { status: { kind: 'error', code: 'invalid_request', message: 'host_bind resume token did not advance' } };
      }
      importAfter = next;
    }
    if (last === undefined) {
      return { status: { kind: 'error', code: 'invalid_request', message: 'host_bind produced no page' } };
    }
    const canRead = input.mode === 'read' || last.import !== undefined;
    const conversation = new HostConversation({
      sessionId: last.sessionId,
      mode: input.mode,
      workspaceId: input.workspaceId,
      canRead,
      liveSupported: true,
      admissionSupported: gate.admissionSupported,
      transport: this.#transport,
      replica: this.#replica,
    });
    return { status: { kind: 'ready' }, conversation, detail: last };
  }

  /** host_create_session; never falls back to create_session for a native host. */
  async create(input: {
    hostRef: string;
    workspaceId: string;
    profileJson: string;
    requestId?: string;
  }): Promise<HostOperationResult<HostCreatedSession>> {
    const gate = await this.#gateHost(input.hostRef);
    if (gate.status.kind !== 'ready') return { status: gate.status };
    const requestId = input.requestId ?? randomUUID();
    let created: HostCreatedSession;
    try {
      created = await this.#transport.hostCreateSession({
        requestId,
        hostRef: input.hostRef,
        workspaceId: input.workspaceId,
        profileJson: input.profileJson,
      });
    } catch (error) {
      return { status: hostStatusForError(error, { operation: 'host_create_session' }) };
    }
    const conversation = new HostConversation({
      sessionId: created.sessionId,
      mode: 'continue',
      workspaceId: input.workspaceId,
      canRead: true,
      liveSupported: true,
      admissionSupported: gate.admissionSupported,
      transport: this.#transport,
      replica: this.#replica,
    });
    return { status: { kind: 'ready' }, conversation, detail: created };
  }

  /**
   * Resolve the host and its advertised admission support before bind/create.
   */
  async #gateHost(hostRef: string): Promise<{ status: HostUiStatus; admissionSupported: boolean }> {
    const { status, hosts } = await this.describe();
    const host = hosts.find((candidate) => candidate.hostRef === hostRef);
    if (status.kind === 'no_hosts' || (status.kind === 'ready' && host === undefined)) {
      return { status: { kind: 'disabled', hostRef }, admissionSupported: false };
    }
    return { status, admissionSupported: host?.operations.includes('submit_admission') === true };
  }
}

/** Group a raw catalog by authorized workspace, keeping unregistered rows separate. */
export function groupCatalog(result: HostCatalogResult): readonly HostCatalogGroup[] {
  const groups: HostCatalogGroup[] = result.workspaces.map((workspace) => ({
    workspaceId: workspace.workspaceId,
    title: workspace.title,
    canRead: workspace.canRead,
    canContinue: workspace.canContinue,
    canCreate: workspace.canCreate,
    sessions: result.sessions.filter((session) => session.workspaceId === workspace.workspaceId),
  }));
  const known = new Set(result.workspaces.map((workspace) => workspace.workspaceId));
  const orphans = result.sessions.filter((session) => !known.has(session.workspaceId));
  if (orphans.length > 0) {
    groups.push({
      workspaceId: UNREGISTERED_WORKSPACE,
      title: 'Other conversations',
      canRead: false,
      canContinue: false,
      canCreate: false,
      sessions: orphans,
    });
  }
  return groups;
}

/** True when a published authority triple allows at least one of read/continue/create. */
export function anyAuthority(group: { canRead: boolean; canContinue: boolean; canCreate: boolean }): boolean {
  return group.canRead || group.canContinue || group.canCreate;
}

export { hasMore };
