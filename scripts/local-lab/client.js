window.__ModuleLoader__.load({
  id: 'dsh-rovewire-local-lab',
  factory(require) {
    const { createElement: h, useEffect, useRef, useState } = require('react');
    const { createScope, MutableSessionEventSource } = require('@deepseek-ai/dsh-api-session-controller');
    const { createSnapshotStore } = require('@deepseek-ai/dsh-client-store');
    const kind = 'rovewire-conversation';
    const label = 'Rovewire 对话';
    const unsupported = async () => ({
      ok: false, error: { code: 'rovewire/unsupported', message: '此联调会话仅支持串行文本指令', details: {} },
    });

    async function action(type, fields) {
      const reply = await fetch('/rovewire-connect/action', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, ...fields }),
      });
      const data = await reply.json();
      if (!reply.ok) throw new Error(data.message ?? 'Rovewire 请求失败');
      return data;
    }

    function makeBinding(ctx, viewId, initial) {
      const sessionId = 'rovewire-lab-' + initial.sessionId;
      const scoped = createScope(ctx, sessionId);
      const empty = createSnapshotStore(undefined);
      const state = createSnapshotStore({
        sessionId, blank: false, running: false, openState: 'open', pendingSubmissions: [],
        subagent: null, removed: false, openError: null, hasMore: false, historyWasPartial: false,
        loadingOlder: false, historyLoadStatus: 'idle', promptError: null, lastAgentError: null,
        promptAttempted: false, awaitingFirstTurn: false,
      });
      const eventSource = new MutableSessionEventSource();
      const detailRefs = new Map();
      const detailsInFlight = new Set();
      let syncRequest;
      let busy = false;
      let disposed = false;
      let synced = false;
      let confirmed = 0;
      let sequence = 0;
      let turn = 0;
      let step = 0;
      let reasoning = '';
      let toolId;
      let stepOpen = false;
      let submission;

      const update = (delta) => state.set({ ...state.getSnapshot(), ...delta });

      function project(snapshot) {
        const entries = [];
        const append = (type, data, surface = false) => {
          const seq = sequence++;
          entries.push({
            type: 'event',
            event: { seq, time: Date.now(), type, data, ...(surface ? { surfaceOp: 'append' } : {}) },
          });
        };
        for (const row of snapshot.rows.filter(({ cursor }) => cursor > confirmed)) {
          const boundary = () => ({ turn, step });
          const text = (value) => ({ type: 'text', text: value });
          const assistant = (...parts) => append('assistant/message', {
            ...boundary(), message: { id: sessionId + '/assistant/' + sequence, role: 'assistant', source: { kind: 'model', provider: 'rovewire', model: 'simulator' }, content: parts }, stream: [],
          }, true);
          switch (row.kind) {
            case 'user':
              turn++;
              step = 0;
              toolId = undefined;
              reasoning = '';
              append('turn/start', { turn });
              append('user/message', {
                id: sessionId + '/user/' + turn, role: 'user', source: { kind: 'user' }, content: [text(row.text)],
              }, true);
              break;
            case 'reasoning':
              reasoning += row.text;
              break;
            case 'step':
              if (row.status === 'running') {
                step++;
                stepOpen = true;
                append('step/start', boundary());
              } else if (stepOpen) {
                append('step/end', boundary());
                stepOpen = false;
              }
              break;
            case 'tool':
              if (row.status === 'running') {
                toolId = sessionId + '/tool/' + row.cursor;
                const args = JSON.stringify({ operation: row.operation });
                assistant(...(reasoning ? [{ type: 'reasoning', text: reasoning }] : []),
                  { type: 'tool-call', id: toolId, name: row.name, arguments: args });
                reasoning = '';
                append('tool/call', { ...boundary(), callId: toolId, name: row.name, arguments: args });
              } else if (toolId) {
                if (row.hasDetail) detailRefs.set(toolId, { cursor: row.cursor, summary: row.summary });
                append('tool/result', {
                  ...boundary(), message: {
                    id: sessionId + '/result/' + row.cursor, role: 'tool', source: { kind: 'tool', callId: toolId }, toolCallId: toolId,
                    content: [text(row.summary)], isError: row.status === 'failed',
                  },
                }, true);
              }
              break;
            case 'agent':
              if (!stepOpen) {
                step++;
                append('step/start', boundary());
              }
              assistant(...(reasoning ? [{ type: 'reasoning', text: reasoning }] : []), text(row.text));
              reasoning = '';
              if (!stepOpen) append('step/end', boundary());
              break;
            case 'task':
              if (['completed', 'failed', 'cancelled', 'outcome_unknown'].includes(row.status)) {
                append('turn/end', { turn, reason: { kind: row.status === 'completed' ? 'completed' : 'interrupted' } });
              }
              break;
          }
        }
        confirmed = snapshot.confirmedCursor;
        for (const entry of entries) eventSource.append(entry);
        update({ running: !snapshot.canSubmit });
      }

      const timer = window.setInterval(async () => {
        if (disposed || synced || busy || detailsInFlight.size || !state.getSnapshot().running) return;
        synced = true;
        syncRequest = action('sync', { viewId });
        try {
          const snapshot = await syncRequest;
          if (!disposed) project(snapshot);
        } catch (error) {
          if (!disposed) update({ lastAgentError: error.message });
        } finally { synced = false; syncRequest = undefined; }
      }, 250);

      async function expandTool(callId) {
        const reference = detailRefs.get(callId);
        if (disposed || reference === undefined || detailsInFlight.has(callId)) return;
        detailsInFlight.add(callId);
        let content;
        try {
          await syncRequest?.catch(() => {});
          const result = await action('detail', { viewId, cursor: reference.cursor });
          if (result.state !== 'verified') throw new Error(result.message);
          content = [result.content, 'SHA-256 ' + result.sha256].join('\n');
          detailRefs.delete(callId);
        } catch (error) {
          content = 'Rovewire detail unavailable: ' + error.message;
        } finally { detailsInFlight.delete(callId); }
        if (disposed) return;

        // Keep the native Tool node identity and disclosure state while upgrading its result.
        const value = reference.summary + '\n\n' + content;
        const window = eventSource.getSnapshot();
        eventSource.replace(window.entries.map((entry) => {
          const event = entry.event;
          if (event.type !== 'tool/result' || event.data.message.toolCallId !== callId) return entry;
          const message = { ...event.data.message, content: [{ type: 'text', text: value }] };
          return { ...entry, event: { ...event, data: { ...event.data, message } } };
        }), false);
      }

      const session = {
        sessionId,
        getSnapshot: () => state.getSnapshot(),
        subscribe: (listener) => state.subscribe(listener),
        projections: { faceOf: () => empty },
        beginSubmission(input) {
          const requestId = crypto.randomUUID();
          submission = { input, requestId };
          return { requestId, abandon() { if (submission?.requestId === requestId) submission = undefined; } };
        },
        async prompt(content, _mode, signal, requestId) {
          if (busy || state.getSnapshot().running || signal?.aborted) return unsupported();
          if (content.some((part) => part.type !== 'text')) return unsupported();
          const pending = submission?.requestId === requestId ? submission : undefined;
          submission = undefined;
          busy = true;
          update({ running: true, promptAttempted: true, lastAgentError: null });
          try {
            project(await action('submit', { viewId, prompt: content.map((part) => part.text).join('\n') }));
            pending?.input.onAccept?.();
            pending?.input.onRetire?.({ reason: 'observed', attachments: [] });
            return { ok: true, value: { accepted: true } };
          } catch (error) {
            update({ running: false, lastAgentError: error.message });
            pending?.input.onRetire?.({ reason: 'failed' });
            return { ok: false, error: { code: 'rovewire/failed', message: error.message, details: {} } };
          } finally { busy = false; }
        },
        cancel: unsupported, updateQueue: unsupported, rename: unsupported, command: unsupported,
        readAttachment: unsupported, loadOlder: async () => {}, loadThrough: async () => {}, consumeOlder: () => false,
      };
      const binding = { sessionId, session, eventSource, ctx: scoped.ctx };
      let remove;
      try {
        remove = ctx.sessions.registerRovewireLabBinding(binding);
        project(initial);
      } catch (error) {
        window.clearInterval(timer);
        void scoped.fiber.dispose();
        throw error;
      }
      function release() {
        if (disposed) return;
        disposed = true;
        window.clearInterval(timer);
        remove();
        detailRefs.clear();
        void scoped.fiber.dispose();
      }
      return { sessionId, binding, ready: Promise.resolve(binding), release, expandTool, [Symbol.dispose]: release };
    }

    function MountedConversation({ renderFactorySlot }) {
      return renderFactorySlot('conversation.content', {
        variant: 'embedded', phase: 'active', hero: false, onWorkspaceSelected: () => {},
      }, { slots: { views: ({ renderSlot }) => renderSlot('conversation.session', { view: 'chat' }) } });
    }

    function Setup({ ctx, SessionProvider, renderSlot }) {
      const nativeChat = useRef(null);
      const [configuration, setConfiguration] = useState();
      const [reference, setReference] = useState();
      const [error, setError] = useState('');
      const [creating, setCreating] = useState(false);
      useEffect(() => {
        let alive = true;
        action('open').then((result) => { if (alive) setConfiguration(result); },
          (failure) => { if (alive) setError(failure.message); });
        return () => { alive = false; };
      }, []);
      useEffect(() => {
        if (!reference || !nativeChat.current) return;
        const frame = nativeChat.current;
        // Observe the official ToolRow's ARIA disclosure. The native row owns all clicks and keys.
        const observer = new MutationObserver((records) => {
          for (const record of records) {
            const element = record.target;
            if (element.getAttribute('aria-expanded') !== 'true') continue;
            const row = element.closest('[data-tool]')?.closest('[data-chat-call-id]');
            if (row) void reference.expandTool(row.getAttribute('data-chat-call-id'));
          }
        });
        observer.observe(frame, { subtree: true, attributes: true, attributeFilter: ['aria-expanded'] });
        return () => { observer.disconnect(); reference.release(); };
      }, [reference]);
      async function create(event) {
        event.preventDefault();
        if (!configuration || creating) return;
        const data = new FormData(event.currentTarget);
        setCreating(true);
        setError('');
        try {
          const { viewId, device } = configuration;
          const snapshot = await action('create', {
            viewId, selection: { deviceId: device.id, workspaceId: data.get('workspace'), presetId: data.get('preset') },
          });
          setReference(makeBinding(ctx, viewId, snapshot));
        } catch (failure) { setError(failure.message); }
        finally { setCreating(false); }
      }
      if (reference) {
        return h('div', { ref: nativeChat, 'data-rovewire-native-chat': '', style: { display: 'flex', flexDirection: 'column',
          minHeight: 0, height: '100%', overflow: 'hidden' } },
        h('style', {}, '[data-rovewire-native-chat] [data-composer-card] button[aria-haspopup="menu"][aria-busy] { display: none; }'),
        h(SessionProvider, { session: reference }, renderSlot('rovewire.lab.conversation', {})));
      }
      return h('div', { style: { padding: '1rem' } },
        error && h('p', { role: 'alert' }, error),
        configuration && h('form', { onSubmit: create },
          h('p', {}, configuration.device.label),
          h('label', { style: { display: 'block' } }, '工作区 ', h('select', { name: 'workspace' },
            configuration.device.workspaces.map((item) => h('option', { value: item.id, key: item.id }, item.label)))),
          h('label', { style: { display: 'block' } }, '权限预设 ', h('select', { name: 'preset' },
            configuration.presets.map((item) => h('option', { value: item.id, key: item.id }, item.label)))),
          h('button', { type: 'submit', disabled: creating, style: { marginTop: '1rem' } }, '新建远端会话')),
      );
    }

    return {
      inject: ['slots', 'sessions', 'sidebarRightTabs'],
      apply(ctx) {
        if (typeof ctx.sessions.registerRovewireLabBinding !== 'function') {
          throw new Error('The isolated DSH external-binding adapter was not installed');
        }
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: kind, kind, keepMounted: true,
          title: () => label,
          guide: [{ id: kind, order: 80, title: () => label, description: () => '在右侧打开独立的远端对话' }],
        }), 'Rovewire right sidebar tab');
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab', key: kind,
          children: { 'rovewire.lab.conversation': { kind: 'single', scope: 'session' } },
        }, (props) => h(Setup, { ...props, ctx }))), 'Rovewire tab body');
        ctx.effect(() => ctx.slots.inject('rovewire.lab.conversation', () => ctx.slots.register({
          name: 'rovewire.lab.conversation',
        }, MountedConversation)), 'Native conversation factory');
      },
    };

  },
});
