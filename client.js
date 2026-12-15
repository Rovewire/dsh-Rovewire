window.__ModuleLoader__.load({
  id: '@rovewire-labs/dsh-rovewire',
  factory: function (require) {
    var React = require('react');
    var h = React.createElement;
    var useEffect = React.useEffect;
    var useMemo = React.useMemo;
    var useRef = React.useRef;
    var useState = React.useState;
    var useSyncExternalStore = React.useSyncExternalStore;
    var createScope = require('@deepseek-ai/dsh-api-session-controller').createScope;
    var MutableSessionEventSource = require('@deepseek-ai/dsh-api-session-controller').MutableSessionEventSource;
    var scopeOf = require('@deepseek-ai/dsh-api-session-controller').scopeOf;
    var createSnapshotStore = require('@deepseek-ai/dsh-client-store').createSnapshotStore;
    var reactDom = require('react-dom');
    var createPortal = reactDom && reactDom.createPortal;

    var TAB_KIND = 'rovewire';
    var TAB_ID = 'rovewire-panel';
    var REMOTE_PANEL = 'rovewire.remote';
    var REMOTE_SLOT = 'rovewire.remote.session';
    var ROUTE = '/rovewire-connect';
    var device = null;
    var store = null;

    function action(type, fields, signal) {
      return fetch(ROUTE + '/action', {
        method: 'POST',
        signal: signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.assign({ type: type }, fields || {})),
      }).then(function (reply) {
        return reply.json().then(function (data) {
          if (!reply.ok) throw Object.assign(new Error(data.message || 'Rovewire request failed'), { code: data.code });
          return data;
        });
      });
    }

    function tokenStyle(extra) {
      return Object.assign({
        fontFamily: 'inherit',
        fontSize: 13,
        lineHeight: '20px',
        color: 'var(--dsw-alias-label-primary)',
      }, extra || {});
    }

    function iconButtonStyle(disabled) {
      return {
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        width: 28, height: 28, padding: 0, border: 'none', borderRadius: 'var(--dsw-radius-sm, 6px)',
        background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
        cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.45 : 1,
      };
    }

    var ATTACHMENT_FILE_LIMIT = 8 * 1024 * 1024;
    var ATTACHMENT_TOTAL_LIMIT = 16 * 1024 * 1024;
    var ATTACHMENT_CHUNK = 16 * 1024;
    var piFileStagers = new Map();

    // The native composer delegates draft file staging to fileUpload. Remote
    // Pi bindings own their receipts and keep the Blob until Gateway admission.
    function installPiFileStaging(ctx) {
      var service = ctx.get('fileUpload');
      if (!service || typeof service.upload !== 'function' || typeof service.uploadImage !== 'function') return function () {};
      var overrides = ['upload', 'uploadImage'].map(function (method) {
        var original = service[method];
        var override = function (sessionId, data, mediaOrName, nameOrSignal, signal) {
          var stage = piFileStagers.get(sessionId);
          if (!stage) return original.apply(this, arguments);
          return method === 'uploadImage'
            ? stage(data, mediaOrName, nameOrSignal, signal)
            : stage(data, 'application/octet-stream', mediaOrName, nameOrSignal);
        };
        service[method] = override;
        return function () { if (service[method] === override) service[method] = original; };
      });
      return function () { overrides.forEach(function (restore) { restore(); }); };
    }

    function encodeChunk(bytes) {
      return btoa(String.fromCharCode.apply(null, bytes));
    }

    function bytesOfImage(data) {
      if (typeof data !== 'string' || data.length > Math.ceil(ATTACHMENT_FILE_LIMIT / 3) * 4) {
        throw new Error('图片超过 8 MiB，或图片数据不可用');
      }
      return Uint8Array.from(atob(data), function (byte) { return byte.charCodeAt(0); });
    }

    function createDshMutationSender(send, getStorage) {
      return function (scope, sessionId, host, submissionSessionId, sessionRoute) {
        function roots(family, id) {
          var suffix = '.v1/' + JSON.stringify([scope, id]) + '/';
          return { plain: 'rovewire.' + family + '.pending' + suffix, attached: 'rovewire.' + family + '.attached' + suffix };
        }
        // Legacy Pi keys are host::native. R2 formerly shared their namespace
        // but used either a Core UUID (create) or a native digest (open).
        var nativeDigest = /^[a-f0-9]{64}$/;
        var coreId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
        var ambiguous = nativeDigest.test(sessionId) || coreId.test(sessionId);
        var family = !host ? 'dsh' : submissionSessionId ? 'r2' : ambiguous ? 'legacy' : 'pi';
        var primary = roots(family, submissionSessionId || sessionId);
        var locations = [primary];
        // Reconcile old records only through a bound lookup. Never resubmit a
        // pre-upgrade intent whose original binding cannot be verified.
        if (host && submissionSessionId) {
          if (coreId.test(submissionSessionId)) locations.push(roots('pi', submissionSessionId));
          if (nativeDigest.test(sessionId)) locations.push(roots('pi', sessionId));
        }

        function find(saved, id) {
          for (var root of locations) {
            var key = root.plain + id;
            var value = saved.getItem(key);
            if (value !== null) return { key: key, prompt: value, primary: root === primary };
            key = root.attached + id;
            value = host ? saved.getItem(key) : null;
            if (value !== null) {
              var intent = JSON.parse(value);
              return { key: key, prompt: intent.prompt, attachments: intent.attachments, primary: root === primary };
            }
          }
        }

        function storage() {
          if (!scope) throw new Error('The Gateway must identify both devices before sending a remote instruction.');
          return getStorage();
        }

        async function dispatch(saved, key, requestId, prompt, recover, resendMissing, attachments) {
          var result;
          try {
            var body = { sessionId: sessionId, submissionScope: scope, requestId: requestId, prompt: prompt,
              submissionSessionId: submissionSessionId, sessionRoute: sessionRoute };
            if (attachments) body.attachments = attachments;
            result = await send(recover ? 'recoverTurn' : 'submit', body);
            if (recover && resendMissing && result.receiptMissing === true) result = await send('submit', body);
          } catch (error) {
            throw new Error((host ? 'Remote outcome is unknown. Check the saved submission. ' : 'Remote outcome is unknown. Retry the saved submission. ') + error.message);
          }
          if (host) {
            if (result.settled === true || result.admittedOnly === true) saved.removeItem(key);
            if (result.status !== 'ok') throw new Error(result.message || 'Host turn status unavailable');
            return result;
          }
          if (result.status === 'error' && result.admission === 'rejected') {
            saved.removeItem(key);
            throw new Error(result.message || 'DSH rejected the instruction');
          }
          if (result.status !== 'ok' || result.admission !== 'accepted') {
            throw new Error('Remote outcome is unknown. Retry the saved submission.');
          }
          saved.removeItem(key);
          return result;
        }

        return {
          pending: function () {
            var saved = storage();
            var records = [];
            for (var i = 0; i < saved.length; i++) {
              var key = saved.key(i);
              if (!key) continue;
              for (var root of locations) {
                var prefix = host && key.startsWith(root.attached) ? root.attached : root.plain;
                if (!key.startsWith(prefix)) continue;
                var id = key.slice(prefix.length);
                var intent = find(saved, id);
                if (intent && intent.key === key) records.push({ requestId: id, prompt: intent.prompt });
              }
            }
            return records;
          },
          uploadChunk: function (attachment, offset, data, signal) {
            return send('attachmentChunk', { sessionId: sessionId, submissionScope: scope, submissionSessionId: submissionSessionId,
              sessionRoute: sessionRoute, attachment: attachment, offset: offset, data: data }, signal);
          },
          submit: async function (prompt, requestId, attachments) {
            var saved = storage();
            if (host && this.pending().length > 0) throw new Error('Check the pending Pi turn before sending again.');
            var id = requestId || crypto.randomUUID();
            var key = (attachments ? primary.attached : primary.plain) + id;
            // Persist only the intent and verified attachment references.
            saved.setItem(key, attachments ? JSON.stringify({ prompt: prompt, attachments: attachments }) : prompt);
            return dispatch(saved, key, id, prompt, false, false, attachments);
          },
          check: async function (id) {
            var saved = storage();
            var intent = find(saved, id);
            if (!intent) return { settled: true };
            return dispatch(saved, intent.key, id, intent.prompt, true, false, intent.attachments);
          },
          retry: async function (id) {
            var saved = storage();
            var intent = find(saved, id);
            if (!intent) throw new Error('This submission is no longer pending.');
            return dispatch(saved, intent.key, id, intent.prompt, host, intent.primary, intent.attachments);
          },
        };
      };
    }

    /**
     * Session binding adapter for the remote three-column UI.
     *
     * The pinned DSH rc.3 client has no public registration hook for a
     * browser-only Session presentation; the isolated lab therefore patches
     * the Session Controller at install time. A clean package install cannot
     * patch host files, so when the hook is absent this function installs the
     * same accessor contract on the live `sessions` service at runtime. It is
     * a transitional bridge: a host that ships the supported hook is used
     * as-is, and the added methods are inert while no binding is registered.
     */
    function installSessionBindingAdapter(ctx) {
      var sessions = ctx.sessions;
      if (sessions && typeof sessions.registerRovewireLabBinding === 'function') {
        return { register: function (binding) { return sessions.registerRovewireLabBinding(binding); } };
      }
      if (!sessions || typeof sessions.binding !== 'function' || typeof sessions.scope !== 'function'
          || typeof sessions.sessionOf !== 'function') return null;
      var installed = sessions.__rovewireBindingAdapter;
      if (installed) return installed;
      var bindings = new Map();
      var originalBinding = sessions.binding;
      var originalScope = sessions.scope;
      var originalSessionOf = sessions.sessionOf;
      var originalRetainInfo = sessions.retainInfo;
      // Harness 0.3 follows a transcript only while its conversation facet
      // has an owner. A remote binding lives in this adapter, outside the
      // local Session catalog. Registering it owns one presentation reference.
      var retained = Object.freeze({
        referenceCount: 1, retainedBy: Object.freeze({ rovewire: 1 }),
        retainedFacets: Object.freeze({ conversation: 1 }),
      });
      var released = Object.freeze({ referenceCount: 0, retainedBy: Object.freeze({}) });
      var adapter = {
        register: function (binding) {
          var id = binding.sessionId;
          if (bindings.has(id)) throw new Error('A Rovewire Session binding is already registered for ' + id);
          var info = createSnapshotStore(retained);
          var owner = { binding: binding, retention: { getSnapshot: info.getSnapshot, subscribe: info.subscribe } };
          bindings.set(id, owner);
          return function () {
            if (bindings.get(id) !== owner) return;
            bindings.delete(id);
            info.set(released);
          };
        },
      };
      if (typeof originalRetainInfo === 'function') {
        sessions.retainInfo = function (id) {
          var owner = bindings.get(id);
          return owner ? owner.retention : originalRetainInfo.call(this, id);
        };
      }
      sessions.binding = function (id) {
        var owner = bindings.get(id);
        return owner ? owner.binding : originalBinding.call(this, id);
      };
      sessions.scope = function (id) {
        var owner = bindings.get(id);
        return owner ? owner.binding.ctx : originalScope.call(this, id);
      };
      sessions.sessionOf = function (candidate) {
        var id = scopeOf(candidate);
        var owner = id === undefined ? undefined : bindings.get(id);
        return owner ? owner.binding.session : originalSessionOf.call(this, candidate);
      };
      sessions.registerRovewireLabBinding = adapter.register;
      sessions.__rovewireBindingAdapter = adapter;
      return adapter;
    }

    function registerPiInputSources(triggers, activeBinding) {
      function bindingFor(session) {
        var binding = activeBinding();
        return binding && binding.isHostBinding && binding.sessionId === session.sessionId ? binding : null;
      }

      return ['command', 'file', 'session'].map(function (kind) {
        var name = { command: 'Pi commands', file: 'Pi files', session: 'Pi conversations' }[kind];
        return triggers.registerSource({
          trigger: kind === 'command' ? '/' : '@',
          name: name,
          order: -10,
          candidates: async function (session, request) {
            var binding = bindingFor(session);
            if (!binding || (kind === 'command' && request.position !== 'leading')) return [];
            var result = await action('inputCandidates', {
              sessionId: binding.serverId, sessionRoute: binding.sessionRoute, kind: kind, query: request.query,
            }, request.signal);
            if (request.signal.aborted || bindingFor(session) !== binding) return [];
            if (result.status !== 'ok') throw new Error(result.message || 'Pi input discovery failed');
            return result.candidates.map(function (candidate) {
              return { name: candidate.label, description: candidate.description, id: candidate.id };
            });
          },
          onPick: function (pick) {
            var binding = bindingFor(pick.session);
            if (!binding) return;
            var id = pick.candidate.id;
            if (kind !== 'command') {
              return { insert: { source: name, ref: id, label: '@' + pick.candidate.name, clipboardText: '@' + id } };
            }
            var command = '/' + id;
            return { claim: {
              token: command + ' ',
              hint: pick.candidate.description,
              submit: async function (args) {
                if (bindingFor(pick.session) !== binding) return { kind: 'error', text: 'Pi session changed' };
                try {
                  await binding.submit(args ? command + ' ' + args : command);
                  return { kind: 'success' };
                } catch (error) {
                  return { kind: 'error', text: error.message };
                }
              },
            } };
          },
          codec: kind === 'command' ? undefined : {
            clipboardText: function (id) { return '@' + id; },
            serialize: async function (id) { return '[rovewire-ref:' + kind + ':' + encodeURIComponent(id) + ']'; },
          },
        });
      });
    }

    function createRemoteStore(ctx) {
      var state = {
        sessions: [], settings: null, device: null, presets: [], activeSessionId: undefined,
        view: undefined, permission: null, binding: null, panel: 'devices',
        settingsOpen: false, loading: false, error: '', creating: false, saveState: '', notice: '', dshSessions: false,
        hostSessions: false, hostStatus: null, hostDraft: [], hostRunningTools: [],
        // Gateway and Pi layers are independent. `gateway: 'stopped'` selects
        // the dedicated stopped view and suppresses every stale list below.
        gateway: 'stopped', pi: 'unavailable', command: null, canStart: false, checking: false,
        statusLoaded: false, launchNotice: '', attach: 'none',
      };
      var listeners = new Set();
      var shadowDisposers = [];
      var activeBinding = null;
      // A setup transition invalidates pending work even when the same
      // Gateway returns with the same token (or a legacy route has none).
      var setupGeneration = 0;
      var dshMutation = createDshMutationSender(action, function () { return window.localStorage; });
      function emit() { listeners.forEach(function (listener) { listener(); }); }
      function update(patch) { state = Object.assign({}, state, patch); emit(); }
      function subscribe(listener) { listeners.add(listener); return function () { listeners.delete(listener); }; }
      function snapshot() { return state; }

      function installShadows() {
        if (shadowDisposers.length > 0) return;
        try {
          shadowDisposers.push(ctx.slots.inject('conversation.input.permission', function () {
            return ctx.slots.register({
              name: 'conversation.input.permission', priority: -1,
              inject: function () { return { hooks: { store: { getSnapshot: snapshot, subscribe: subscribe }, select: selectPermission } }; },
            }, RemotePermissionControl);
          }));
          shadowDisposers.push(ctx.slots.inject('conversation.input.model', function () {
            return ctx.slots.register({ name: 'conversation.input.model', priority: -1, inject: function () { return { available: false }; } }, function () { return null; });
          }));
        } catch (error) {
          console.error('[rovewire] composer slot shadow failed:', error);
          removeShadows();
        }
      }
      function removeShadows() {
        while (shadowDisposers.length > 0) {
          try { shadowDisposers.pop()(); } catch (error) { console.error('[rovewire] shadow dispose failed:', error); }
        }
      }

      function releaseBinding() {
        if (activeBinding && typeof activeBinding.release === 'function') activeBinding.release();
        activeBinding = null;
      }

      function showGatewaySetup() {
        setupGeneration++;
        localSessionSelected();
        device = null;
        update({
          sessionRoute: undefined, creating: false, notice: '', saveState: '',
          gateway: 'unconfigured', pi: 'unavailable', statusLoaded: true, attach: 'none',
          checking: false, loading: false, canStart: false, command: null, error: '', launchNotice: '',
          sessions: [], settings: null, settingsOpen: false, presets: [], device: null,
          dshSessions: false, hostSessions: false, hostStatus: null,
        });
      }

      function refresh() {
        if (state.checking) return Promise.resolve(undefined);
        var generation = setupGeneration;
        update({ loading: true, error: '', checking: true, launchNotice: '' });
        function fetchState(retries) {
          if (generation !== setupGeneration) return Promise.resolve(undefined);
          return fetch(ROUTE + '/state').then(function (reply) {
            return reply.json().then(function (data) {
              if (!reply.ok) throw Object.assign(new Error(data.message || 'Rovewire state is unavailable'), { code: data.code });
              if (data.stateDetail === 'pending' && retries > 0) {
                return new Promise(function (resolve) { setTimeout(resolve, 250); })
                  .then(function () { return fetchState(retries - 1); });
              }
              return data;
            });
          });
        }
        function accept(data) {
          if (generation !== setupGeneration) return;
          if (data.gateway === 'unconfigured') {
            showGatewaySetup();
            return data;
          }
          if (data.stateDetail === 'pending') {
            update({ loading: false, checking: false, error: '会话列表暂未就绪，请查看状态后重试。' });
            return data;
          }
          var gateway = data.gateway === 'ready' ? 'ready' : 'stopped';
          var pi = data.pi === 'connected' || data.pi === 'disabled' ? data.pi : 'unavailable';
          var changed = state.sessionRoute !== data.sessionRoute;
          if (changed && activeBinding) localSessionSelected();
          device = gateway === 'stopped' ? null : (data.device || null);
          update({
            sessionRoute: data.sessionRoute, gateway: gateway, pi: pi, command: typeof data.command === 'string' ? data.command : null,
            canStart: data.canStart === true, checking: false, loading: false, error: '', statusLoaded: true,
            sessions: gateway === 'stopped' ? [] : (data.sessions || []),
            settings: data.settings || state.settings,
            device: device,
            presets: gateway === 'stopped' ? [] : (data.presets || []).map(clone),
            dshSessions: gateway !== 'stopped' && data.dshSessions === true,
            hostSessions: gateway !== 'stopped' && data.hostSessions === true,
            hostStatus: gateway === 'stopped' ? null : (data.hostStatus || null),
            // A ready Gateway with an attach-only entry has not opened this
            // process's link yet. The panel performs that explicit step (a
            // bridge spawn plus Hello) instead of waiting on an empty list.
            attach: gateway === 'stopped' ? 'none' : (data.attach || (data.linked === true ? 'ready' : 'required')),
          });
          return data;
        }
        return fetchState(3).then(accept).then(function (data) {
          if (generation === setupGeneration && data && data.gateway === 'ready' && data.linked !== true && data.attach === 'required') {
            return attachThenRefresh();
          }
          return data;
        }).catch(function (error) {
          if (generation !== setupGeneration) return;
          update({ checking: false, loading: false });
          if (isAccessFailure(error)) { loseAccess(error); return; }
          // The first panel mount can race the host route registration; retry once.
          setTimeout(function () {
            fetchState(3).then(accept).catch(function (retry) {
              if (generation !== setupGeneration) return;
              update({ checking: false });
              loseAccess(retry);
            });
          }, 400);
        });
      }

      /**
       * Open the attach-only link once, then read the real projection. The host
       * budgets this separately from the status read, so a cold bridge spawn
       * cannot turn the first panel load into an empty list.
       */
      function attachThenRefresh() {
        var generation = setupGeneration;
        update({ loading: true, attach: 'working' });
        return action('attach', {}).then(function (result) {
          if (generation !== setupGeneration) return;
          if (result && result.attached === true) {
            update({ attach: 'ready', loading: false });
            return refresh();
          }
          update({ attach: 'failed', loading: false, error: result && result.message ? result.message : '无法连接本机 Gateway' });
          return result;
        }).catch(function (error) {
          if (generation !== setupGeneration) return;
          update({ attach: 'failed', loading: false, error: error.message });
          throw error;
        });
      }

      /**
       * Launch the Gateway through the same configured command the packaged
       * install uses. A browser has no local execute permission, so the host
       * answers `canStart: false` plus the exact command; never run a shell here.
       */
      function startGateway() {
        var generation = setupGeneration;
        update({ error: '', launchNotice: '' });
        return action('launch', {}).then(function (result) {
          if (generation !== setupGeneration) return;
          var patch = { gateway: result.gateway === 'ready' ? 'ready' : 'stopped',
            pi: result.pi === 'connected' || result.pi === 'disabled' ? result.pi : 'unavailable',
            command: typeof result.command === 'string' ? result.command : state.command,
            canStart: result.canStart === true };
          if (result.canStart !== true) {
            patch.launchNotice = result.command
              ? '浏览器无法启动本机进程。请复制下面的命令到终端执行：'
              : (result.message || '未配置可用的 Gateway 启动命令。');
          }
          update(patch);
          if (patch.gateway === 'ready') return refresh();
          return result;
        }).catch(function (error) {
          if (generation === setupGeneration) update({ error: error.message });
          throw error;
        });
      }

      /** Re-check Gateway and adapter only. Never starts a process. */
      function checkStatus(silent) {
        var generation = setupGeneration;
        if (silent !== true) update({ error: '', launchNotice: '' });
        return fetch(ROUTE + '/check-status', { cache: 'no-store' }).then(function (reply) {
          return reply.json();
        }).then(function (data) {
          if (generation !== setupGeneration) return;
          if (data.gateway === 'unconfigured') {
            showGatewaySetup();
            return data;
          }
          var gateway = data.gateway === 'ready' ? 'ready' : 'stopped';
          var pi = data.pi === 'connected' || data.pi === 'disabled' ? data.pi : 'unavailable';
          var projectionMayHaveChanged = gateway === 'ready' && data.linked === true
            && (state.gateway !== 'ready' || state.attach !== 'ready'
              || (state.pi !== 'connected' && pi === 'connected'));
          if (gateway === 'stopped') device = null;
          update({ gateway: gateway, pi: pi, checking: false, statusLoaded: true,
            command: typeof data.command === 'string' ? data.command : state.command,
            canStart: data.canStart === true,
            // A ready Gateway with no live link needs the explicit attach step,
            // whether this is the first load or a recovery after a stop.
            attach: gateway === 'stopped' ? 'none'
              : (data.linked === true ? 'ready' : (state.attach === 'working' ? 'working' : 'required')),
            sessions: gateway === 'stopped' ? [] : state.sessions,
            loading: false });
          if (gateway === 'ready' && data.linked !== true && state.attach === 'required') {
            return attachThenRefresh().then(function () { return data; }, function () { return data; });
          }
          if (projectionMayHaveChanged) return refresh().then(function () { return data; });
          return data;
        }).catch(function (error) {
          if (generation !== setupGeneration) return;
          update({ checking: false, loading: false });
          if (silent !== true) update({ error: error.message });
          throw error;
        });
      }

      function loseAccess(error) {
        if (activeBinding) localSessionSelected();
        device = null;
        update({ sessions: [], device: null, presets: [], dshSessions: false, hostSessions: false, hostStatus: null,
          loading: false, checking: false, error: error.message });
      }

      function clone(value) { return JSON.parse(JSON.stringify(value)); }

      function project(binding, payload, final) {
        if (!binding || typeof binding.project !== 'function') return;
        binding.project(payload.view === undefined ? payload : payload.view);
        update({ view: payload.view, permission: payload.permission || state.permission,
          activeSessionId: payload.summary ? payload.summary.sessionId : state.activeSessionId,
          sessions: mergeSummary(state.sessions, payload.summary) });
      }

      function mergeSummary(sessions, summary) {
        if (!summary) return sessions;
        var found = false;
        var next = sessions.map(function (row) {
          if (row.sessionId !== summary.sessionId) return row;
          found = true;
          return summary;
        });
        if (!found) next.unshift(summary);
        return next;
      }

      function open(sessionId) {
        if (state.gateway === 'unconfigured') return Promise.reject(new Error('请先配置 Gateway。'));
        var generation = setupGeneration;
        update({ activeSessionId: sessionId, view: undefined, error: '', permission: state.permission, hostDraft: [], hostRunningTools: [] });
        var route = state.sessionRoute;
        return action('open', { sessionId: sessionId, sessionRoute: route }).then(function (result) {
          if (generation !== setupGeneration || state.sessionRoute !== route) throw new Error('连接已变化，请刷新列表后重新打开会话。');
          if (result.status !== 'ok') throw new Error(result.message || 'Cannot open this session');
          releaseBinding();
          activeBinding = createBinding(ctx, result.summary, result.view, result.permission, loseAccess,
            result.view && ['dsh', 'host'].includes(result.view.kind) ? dshMutation(result.submissionScope,
              result.summary.sessionId, result.view.kind === 'host', result.submissionSessionId, route) : null, update, route);
          update({ binding: activeBinding, sessions: mergeSummary(state.sessions, result.summary) });
          project(activeBinding, result, false);
          installShadows();
          ctx.layout.selectPanel(REMOTE_PANEL);
          if (state.dshSessions || state.hostSessions) return result;
          var opened = activeBinding;
          return action('sync', { sessionId: sessionId, sessionRoute: route }).then(function (synced) {
            if (activeBinding === opened && synced.status === 'ok') project(opened, synced, true);
            return synced;
          }, function () { return undefined; });
        }).catch(function (error) {
          if (generation === setupGeneration) update({ error: error.message });
          throw error;
        });
      }

      function create(selection, confirmed) {
        if (state.gateway === 'unconfigured') return Promise.reject(new Error('请先配置 Gateway。'));
        var generation = setupGeneration;
        update({ creating: true, error: '' });
        var route = state.sessionRoute;
        return action('create', { selection: selection, confirmed: confirmed === true, sessionRoute: route }).then(function (result) {
          if (generation !== setupGeneration || state.sessionRoute !== route) throw new Error('连接已变化，请刷新列表后重新打开会话。');
          if (result.status === 'confirmation_required') { update({ creating: false }); return result; }
          if (result.status !== 'ok') throw new Error(result.message || 'Cannot create the remote session');
          releaseBinding();
          activeBinding = createBinding(ctx, result.summary, result.view, result.permission, loseAccess,
            result.view && ['dsh', 'host'].includes(result.view.kind) ? dshMutation(result.submissionScope,
              result.summary.sessionId, result.view.kind === 'host', result.submissionSessionId, route) : null, update, route);
          update({ binding: activeBinding, activeSessionId: result.summary.sessionId,
            sessions: mergeSummary(state.sessions, result.summary), creating: false });
          project(activeBinding, result, false);
          installShadows();
          ctx.layout.selectPanel(REMOTE_PANEL);
          return result;
        }).catch(function (error) {
          if (generation === setupGeneration) update({ creating: false, error: error.message });
          throw error;
        });
      }

      function submit(prompt) {
        if (!activeBinding) return Promise.reject(new Error('Open a remote session first'));
        update({ error: '' });
        return activeBinding.submit(prompt);
      }

      function selectPermission(presetId, confirmed) {
        if (!state.activeSessionId) return Promise.resolve({ status: 'error', message: 'No active session' });
        var generation = setupGeneration;
        return action('set-permission', { sessionId: state.activeSessionId, presetId: presetId, confirmed: confirmed === true })
          .then(function (result) {
            if (generation === setupGeneration && result.status === 'ok') update({ permission: result.permission, notice: '权限已更新' });
            return result;
          });
      }

      function saveSettings(patch, confirmed) {
        var generation = setupGeneration;
        update({ saveState: 'saving', error: '' });
        return action('update-settings', { settings: patch, confirmed: confirmed === true }).then(function (result) {
          if (generation !== setupGeneration) return;
          if (result.status === 'confirmation_required') { update({ saveState: '' }); return result; }
          if (result.status !== 'ok') throw new Error(result.message || 'Cannot save settings');
          update({ settings: result.settings, saveState: 'saved', notice: '设置已保存' });
          return result;
        }).catch(function (error) {
          if (generation === setupGeneration) update({ saveState: '', error: error.message });
          throw error;
        });
      }

      function addDirectory() {
        var generation = setupGeneration;
        update({ error: '' });
        return ctx.uiWorkspace.pickDirectory().then(function (directory) {
          if (generation !== setupGeneration || directory === null) return { status: 'cancelled' };
          return action('add-directory', { directory: directory }).then(function (result) {
            if (generation !== setupGeneration) return;
            if (result.status === 'ok') update({ settings: result.settings, notice: '目录已加入暴露列表' });
            else if (result.message) update({ error: result.message });
            return result;
          });
        }).catch(function (error) {
          if (generation === setupGeneration) update({ error: error.message });
          return { status: 'error', message: error.message };
        });
      }

      function removeDirectory(id) {
        var generation = setupGeneration;
        return action('remove-directory', { id: id }).then(function (result) {
          if (generation === setupGeneration && result.status === 'ok') update({ settings: result.settings });
          return result;
        });
      }

      function localSessionSelected() {
        if (state.activeSessionId === undefined) return;
        releaseBinding();
        removeShadows();
        try { ctx.layout.selectPanel(null); } catch (ignored) {}
        update({ activeSessionId: undefined, binding: null, view: undefined, permission: null, hostDraft: [], hostRunningTools: [] });
      }

      function dispose() {
        releaseBinding();
        removeShadows();
      }

      return {
        getSnapshot: snapshot, subscribe: subscribe, refresh: refresh, open: open, create: create,
        submit: submit, selectPermission: selectPermission, saveSettings: saveSettings,
        addDirectory: addDirectory, removeDirectory: removeDirectory, localSessionSelected: localSessionSelected,
        startGateway: startGateway, checkStatus: checkStatus,
        setPanel: function (panel) { update({ panel: panel }); },
        toggleSettings: function () { update({ settingsOpen: !state.settingsOpen }); },
        dispose: dispose,
        get binding() { return activeBinding; },
      };
    }

    function isAccessFailure(error) { return error.code === 'authentication' || error.code === 'revoked'; }

    function createBinding(ctx, summary, view, permission, loseAccess, sender, storeUpdate, sessionRoute) {
      var serverId = summary.sessionId;
      var isHostBinding = !!(view && view.kind === 'host');
      var sessionId = 'rovewire-remote-' + serverId;
      var scoped = createScope(ctx, sessionId);
      var empty = createSnapshotStore(undefined);
      var sessionState = createSnapshotStore({
        sessionId: sessionId, blank: false, running: false, openState: 'open', pendingSubmissions: [],
        subagent: null, removed: false, openError: null, hasMore: false, historyWasPartial: false,
        loadingOlder: false, historyLoadStatus: 'idle', promptError: null, lastAgentError: null,
        promptAttempted: false, awaitingFirstTurn: false, remoteSubmissionError: null,
      });
      var eventSource = new MutableSessionEventSource();
      var detailRefs = new Map();
      var detailsInFlight = new Set();
      var disposed = false;
      var sequence = 0;
      var turn = 0;
      var step = 0;
      var reasoning = '';
      var toolId;
      var stepOpen = false;
      var submission;
      var confirmed = 0;
      var busy = false;
      var syncRequest;
      var dshWatch;
      var dshCursor = -1;
      var hostWatch;
      var hostSyncing = false;
      var hostSnapshot = view;
      var optimistic;
      var admittedRequest;
      var renderedHostCursor;
      var renderedHostRunning;
      var renderedEcho;

      function beginHostSend(prompt, requestId) {
        if (!isHostBinding) return requestId;
        var id = requestId || crypto.randomUUID();
        optimistic = { text: prompt, occurredAt: Math.floor(Date.now() / 1000) };
        projectHost(hostSnapshot);
        return id;
      }

      function applySubmitResult(result, requestId) {
        if (disposed) return;
        if (isHostBinding) {
          admittedRequest = result.settled === false && !result.admittedOnly ? requestId : undefined;
          if (optimistic) optimistic.taskId = result.taskId;
          if (!admittedRequest || hostSnapshot.revision === 2) optimistic = undefined;
          projectHost(result.view || hostSnapshot);
        } else if (result.view) {
          project(result.view);
        }
        kickHost();
      }

      function discardOptimistic() {
        optimistic = undefined;
        if (isHostBinding && !disposed) projectHost(hostSnapshot);
      }

      var stagedFiles = new Map();
      var activeUpload;
      var reservationTimer;
      if (isHostBinding) piFileStagers.set(sessionId, stageFile);

      async function stageFile(data, mediaType, name, signal) {
        if (signal && signal.aborted) throw signal.reason;
        if (data instanceof Uint8Array) data = new Blob([data]);
        if (!(data instanceof Blob) || data.size < 1 || data.size > ATTACHMENT_FILE_LIMIT) {
          return { ok: false, error: { code: 'rovewire/attachment-size', message: '附件须为 1 字节至 8 MiB', details: {} } };
        }
        var total = data.size;
        for (var [id, item] of stagedFiles) {
          if (item.expires <= Date.now()) stagedFiles.delete(id);
          else total += item.data.size;
        }
        if (total > 2 * ATTACHMENT_TOTAL_LIMIT || stagedFiles.size >= 32) {
          return { ok: false, error: { code: 'rovewire/attachment-size', message: '暂存附件已达上限', details: {} } };
        }
        var receiptId = crypto.randomUUID();
        name = name || 'attachment';
        stagedFiles.set(receiptId, { data: data, mediaType: mediaType, name: name, expires: Date.now() + 3600000 });
        var file = { attachmentId: receiptId, name: name, bytes: data.size };
        return { ok: true, value: mediaType.startsWith('image/')
          ? { receiptId: receiptId, image: Object.assign(file, { mediaType: mediaType }) }
          : { receiptId: receiptId, file: file } };
      }

      async function uploadAttachments(parts, signal) {
        if (parts.length > 8) throw new Error('每轮最多发送 8 个附件');
        var items = parts.map(function (part) {
          if (part.type === 'image') {
            return { data: new Blob([bytesOfImage(part.data)]), mediaType: part.mediaType, name: part.name };
          }
          var item = part.type === 'file' && stagedFiles.get(part.receiptId);
          if (!item || item.expires <= Date.now()) throw new Error('附件草稿已失效，请重新添加');
          return item;
        });
        if (items.some(function (item) { return item.data.size === 0; })) throw new Error('附件内容为空');
        if (items.reduce(function (total, item) { return total + item.data.size; }, 0) > ATTACHMENT_TOTAL_LIMIT) {
          throw new Error('每轮附件总大小不得超过 16 MiB');
        }
        var refs = [];
        for (var item of items) {
          signal.throwIfAborted();
          var bytes = new Uint8Array(await item.data.arrayBuffer());
          var digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
          var name = (item.name || 'attachment').split(/[\\\\/]/).pop().replace(/[\x00-\x1f\x7f]/g, '').slice(0, 60) || 'attachment';
          var ref = { sha256: Array.from(digest, function (byte) { return byte.toString(16).padStart(2, '0'); }).join(''),
            bytes: bytes.length, media_type: item.mediaType, name: name };
          for (var offset = 0; offset < bytes.length; offset += ATTACHMENT_CHUNK) {
            var chunk = bytes.subarray(offset, offset + ATTACHMENT_CHUNK);
            var encoded = encodeChunk(chunk);
            for (var attempt = 0; ; attempt++) {
              signal.throwIfAborted();
              try {
                var reply = await sender.uploadChunk(ref, offset, encoded, signal);
                if (reply.status !== 'ok') throw Object.assign(new Error(reply.message), { code: reply.code });
                if (reply.nextOffset !== offset + chunk.length) throw Object.assign(new Error('附件上传回执偏移无效'), { code: 'invalid_request' });
                break;
              } catch (error) {
                var transient = !error.code || ['disconnected', 'timeout', 'unavailable', 'gateway_unavailable', 'backpressure'].includes(error.code);
                if (!transient || attempt >= 2) throw error;
              }
            }
          }
          refs.push(ref);
        }
        signal.throwIfAborted();
        return refs;
      }

      function sendPrompt(prompt, requestId, attachments) {
        return sender ? sender.submit(prompt, requestId, attachments) : action('submit', { sessionId: serverId, prompt: prompt });
      }

      function update(delta) { sessionState.set(Object.assign({}, sessionState.getSnapshot(), delta)); }

      function refreshSubmissions() {
        if (!sender) return;
        try {
          update({ savedDshSubmissions: sender.pending(), dshSubmissionError: null });
        } catch (error) {
          update({ dshSubmissionError: error.message });
        }
      }

      async function retrySubmission(id) {
        if (busy || (isHostBinding && submission)) return;
        busy = true;
        update({ retryingDshSubmission: true, dshRetryError: null });
        try {
          var result = await sender.retry(id);
          applySubmitResult(result, id);
          if (isHostBinding) {
            update({ remoteSubmissionError: null });
          }
        } catch (error) {
          update({ dshRetryError: error.message });
        } finally {
          busy = false;
          update({ retryingDshSubmission: false });
          refreshSubmissions();
        }
      }

      function projectedEvents(snapshot) {
        var entries = [];
        function append(type, data, surface) {
          var seq = sequence++;
          entries.push({ type: 'event', event: Object.assign({ seq: seq, time: Date.now(), type: type, data: data }, surface ? { surfaceOp: 'append' } : {}) });
        }
        function boundary() { return { turn: turn, step: step }; }
        function text(value) { return { type: 'text', text: value }; }
        function assistant() {
          var parts = Array.prototype.slice.call(arguments);
          append('assistant/message', Object.assign({}, boundary(), {
            message: { id: sessionId + '/assistant/' + sequence, role: 'assistant',
              source: { kind: 'model', provider: 'rovewire', model: 'remote' }, content: parts }, stream: [],
          }), true);
        }
        var rows = (snapshot.rows || []).filter(function (row) { return row.cursor > confirmed; });
        rows.forEach(function (row) {
          switch (row.kind) {
            case 'user':
              turn += 1; step = 0; toolId = undefined; reasoning = '';
              append('turn/start', { turn: turn });
              append('user/message', { id: sessionId + '/user/' + turn, role: 'user', source: { kind: 'user' }, content: [text(row.text)] }, true);
              break;
            case 'reasoning':
              reasoning += row.text;
              break;
            case 'step':
              if (row.status === 'running') { step += 1; stepOpen = true; append('step/start', boundary()); }
              else if (stepOpen) { append('step/end', boundary()); stepOpen = false; }
              break;
            case 'tool':
              // The host adapter may emit a tool's terminal state as its
              // first row. The native renderer needs a matching invocation.
              if (row.status === 'running' || !toolId) {
                toolId = sessionId + '/tool/' + row.cursor;
                var args = JSON.stringify({ operation: row.operation });
                assistant.apply(null, (reasoning ? [{ type: 'reasoning', text: reasoning }] : []).concat([{ type: 'tool-call', id: toolId, name: row.name, arguments: args }]));
                reasoning = '';
                append('tool/call', Object.assign({}, boundary(), { callId: toolId, name: row.name, arguments: args }));
              }
              if (row.status !== 'running') {
                if (row.hasDetail) detailRefs.set(toolId, { cursor: row.cursor, summary: row.summary });
                append('tool/result', Object.assign({}, boundary(), {
                  message: { id: sessionId + '/result/' + row.cursor, role: 'tool', source: { kind: 'tool', callId: toolId }, toolCallId: toolId,
                    content: [text(row.summary)], isError: row.status === 'failed' },
                }), true);
                toolId = undefined;
              }
              break;
            case 'agent':
              if (!stepOpen) { step += 1; append('step/start', boundary()); }
              assistant.apply(null, (reasoning ? [{ type: 'reasoning', text: reasoning }] : []).concat([text(row.text)]));
              reasoning = '';
              if (!stepOpen) append('step/end', boundary());
              break;
            case 'task':
              if (['completed', 'failed', 'cancelled', 'outcome_unknown'].indexOf(row.status) >= 0) {
                append('turn/end', { turn: turn, reason: { kind: row.status === 'completed' ? 'completed' : 'interrupted' } });
              }
              break;
          }
        });
        confirmed = snapshot.confirmedCursor;
        entries.forEach(function (entry) { eventSource.append(entry); });
        update({ running: pendingOf(snapshot) });
      }

      function pendingOf(snapshot) {
        return (snapshot.tasks || []).some(function (task) {
          return ['completed', 'failed', 'cancelled', 'outcome_unknown'].indexOf(task.state) < 0;
        });
      }

      function project(snapshot) {
        if (snapshot.kind === 'host') { projectHost(snapshot); return; }
        if (snapshot.kind !== 'dsh') { projectedEvents(snapshot); return; }
        snapshot.events.forEach(function (event) {
          if (event.seq > dshCursor) eventSource.append({ type: 'event', event: Object.assign({}, event, { surfaceOp: 'append' }) });
        });
        if (typeof snapshot.cursor === 'number') dshCursor = Math.max(dshCursor, snapshot.cursor);
        update({ running: snapshot.running, lastAgentError: null });
      }

      // Reuse the native transcript projection for the local user echo.
      function buildHostEntries(snapshot, pending) {
        var entries = [];
        var sequence = 0, turn = 0, step = 0, reasoning = '', stepOpen = false, turnOpen = false, toolId;
        var eventTime = 0;
        function appendType(type, data, surface) {
          var seq = sequence++;
          entries.push({ type: 'event', event: Object.assign({ seq: seq, time: eventTime, type: type, data: data }, surface ? { surfaceOp: 'append' } : {}) });
        }
        function boundary() { return { turn: turn, step: step }; }
        function text(value) { return { type: 'text', text: value }; }
        function assistant() {
          var parts = Array.prototype.slice.call(arguments);
          appendType('assistant/message', Object.assign({}, boundary(), {
            message: { id: sessionId + '/assistant/' + sequence, role: 'assistant',
              source: { kind: 'model', provider: 'rovewire', model: 'remote' }, content: parts }, stream: [],
          }), true);
        }
        function endTurn(status) {
          if (!turnOpen) return;
          if (stepOpen) { appendType('step/end', boundary()); stepOpen = false; }
          appendType('turn/end', { turn: turn, reason: { kind: status === 'completed' ? 'completed' : 'interrupted' } });
          turnOpen = false;
        }
        var rows = snapshot.rows || [];
        if (pending) rows = rows.concat(Object.assign({ kind: 'user' }, pending));
        rows.forEach(function (row) {
          if (Number.isSafeInteger(row.occurredAt)) eventTime = row.occurredAt * 1000;
          switch (row.kind) {
            case 'user':
              endTurn('completed');
              turn += 1; step = 0; toolId = undefined; reasoning = ''; turnOpen = true;
              appendType('turn/start', { turn: turn });
              appendType('user/message', { id: sessionId + '/user/' + turn, role: 'user', source: { kind: 'user' }, content: [text(row.text)] }, true);
              break;
            case 'reasoning':
              reasoning += row.text;
              break;
            case 'step':
              if (row.status === 'running' || row.status === 'started') { step += 1; stepOpen = true; appendType('step/start', boundary()); }
              else if (stepOpen) { appendType('step/end', boundary()); stepOpen = false; }
              break;
            case 'tool':
              if (row.status === 'running' || !toolId) {
                toolId = sessionId + '/tool/' + row.cursor;
                var args = JSON.stringify({ operation: row.operation });
                assistant.apply(null, (reasoning ? [{ type: 'reasoning', text: reasoning }] : []).concat([{ type: 'tool-call', id: toolId, name: row.name, arguments: args }]));
                reasoning = '';
                appendType('tool/call', Object.assign({}, boundary(), { callId: toolId, name: row.name, arguments: args }));
              }
              if (row.status !== 'running') {
                if (row.hasDetail) detailRefs.set(toolId, { cursor: row.cursor, summary: row.summary });
                appendType('tool/result', Object.assign({}, boundary(), {
                  message: { id: sessionId + '/result/' + row.cursor, role: 'tool', source: { kind: 'tool', callId: toolId }, toolCallId: toolId,
                    content: [text(row.summary)], isError: row.status === 'failed' },
                }), true);
                toolId = undefined;
              }
              break;
            case 'agent':
              if (!stepOpen) { step += 1; appendType('step/start', boundary()); }
              assistant.apply(null, (reasoning ? [{ type: 'reasoning', text: reasoning }] : []).concat([text(row.text)]));
              reasoning = '';
              if (!stepOpen) appendType('step/end', boundary());
              break;
            case 'task':
              if (['completed', 'failed', 'cancelled', 'outcome_unknown'].indexOf(row.status) >= 0) {
                endTurn(row.status);
              }
              break;
          }
        });
        if (!snapshot.running && !pending) endTurn('completed');
        return entries;
      }

      function projectHost(snapshot) {
        if (disposed) return;
        if (snapshot.revision === 2) {
          if (BigInt(snapshot.confirmedCursor) < BigInt(hostSnapshot.confirmedCursor)) return;
        } else if (snapshot.confirmedCursor < hostSnapshot.confirmedCursor) return;
        // Wait for the receipt to identify any durable replacement for the echo.
        if (snapshot !== hostSnapshot && optimistic && !optimistic.taskId) return;
        hostSnapshot = snapshot;
        if (optimistic && optimistic.taskId && snapshot.rows.some(function (row) {
          return row.kind === 'user' && row.taskId === optimistic.taskId;
        })) optimistic = undefined;
        if (renderedHostCursor !== snapshot.confirmedCursor || renderedEcho !== optimistic
            || renderedHostRunning !== snapshot.running) {
          eventSource.replace(buildHostEntries(snapshot, optimistic), false);
          renderedHostCursor = snapshot.confirmedCursor;
          renderedHostRunning = snapshot.running;
          renderedEcho = optimistic;
        }
        update({ running: busy || !!admittedRequest || snapshot.running === true, lastAgentError: null });
        if (storeUpdate) storeUpdate({
          hostDraft: snapshot.drafts || [],
          hostRunningTools: snapshot.runningTools || [],
        });
      }

      // Follow loops are event-driven: a submission or an open row kicks one,
      // a running/more view keeps it alive, and an idle view stops after a
      // final confirmation. Failures are bounded so a stopped Gateway can
      // never spin "reconnecting" forever.
      var FOLLOW_LIMIT = 5;
      var followFailures = { host: 0, dsh: 0 };

      function kickHost() {
        if (!isHostBinding) { kickDsh(); return; }
        followFailures.host = 0;
        if (hostWatch) clearTimeout(hostWatch);
        hostWatch = setTimeout(followHost, 150);
      }

      function kickDsh() {
        if (isHostBinding) return;
        followFailures.dsh = 0;
        if (dshWatch) clearTimeout(dshWatch);
        dshWatch = setTimeout(followDsh, 0);
      }

      function followHost() {
        if (disposed) return;
        if (hostSyncing) { hostWatch = setTimeout(followHost, 200); return; }
        if (followFailures.host >= FOLLOW_LIMIT) { update({ lastAgentError: '同步已暂停，请手动刷新或重新打开会话' }); return; }
        hostSyncing = true;
        action('sync', { sessionRoute: sessionRoute, sessionId: serverId }).then(async function (result) {
          if (disposed) return;
          if (result.status !== 'ok') throw Object.assign(new Error(result.message), { code: result.code });
          followFailures.host = 0;
          project(result.view);
          if (admittedRequest && !result.view.running) {
            try {
              var receipt = await sender.check(admittedRequest);
              if (disposed) return;
              if (receipt.settled) {
                admittedRequest = undefined;
                discardOptimistic();
              }
              if (receipt.view) project(receipt.view);
            } catch (error) {
              if (disposed) return;
              admittedRequest = undefined;
              discardOptimistic();
              update({ remoteSubmissionError: error.message });
            }
            refreshSubmissions();
          }
          if (busy || admittedRequest || hostSnapshot.running) hostWatch = setTimeout(followHost, 250);
        }).catch(function (error) {
          if (disposed) return;
          if (isAccessFailure(error)) { loseAccess(error); return; }
          followFailures.host += 1;
          update({ lastAgentError: error.message });
          if (followFailures.host < FOLLOW_LIMIT) hostWatch = setTimeout(followHost, 1500);
        }).finally(function () { hostSyncing = false; });
      }

      function followDsh() {
        if (disposed) return;
        if (followFailures.dsh >= FOLLOW_LIMIT) { update({ lastAgentError: '同步已暂停，请手动刷新或重新打开会话' }); return; }
        action('sync', { sessionRoute: sessionRoute, sessionId: serverId, after: dshCursor }).then(function (result) {
          if (disposed) return;
          if (result.status !== 'ok') throw Object.assign(new Error(result.message), { code: result.code });
          followFailures.dsh = 0;
          project(result.view);
          if (result.view && result.view.more) dshWatch = setTimeout(followDsh, 0);
          else if (result.view && result.view.running) dshWatch = setTimeout(followDsh, 500);
        }).catch(function (error) {
          if (disposed) return;
          if (isAccessFailure(error)) { loseAccess(error); return; }
          followFailures.dsh += 1;
          update({ lastAgentError: error.message });
          if (followFailures.dsh < FOLLOW_LIMIT) dshWatch = setTimeout(followDsh, 1000);
        });
      }

      function expandTool(callId) {
        var reference = detailRefs.get(callId);
        if (disposed || !reference || detailsInFlight.has(callId)) return;
        detailsInFlight.add(callId);
        var content;
        action('detail', { sessionRoute: sessionRoute, sessionId: serverId, cursor: reference.cursor }).then(function (result) {
          if (result.status !== 'ok') throw new Error(result.message || 'Detail unavailable');
          if (result.detail.state !== 'verified') throw new Error(result.detail.message || 'Reconnect required');
          content = [result.detail.content, 'SHA-256 ' + result.detail.sha256].join('\n');
          detailRefs.delete(callId);
        }).catch(function (error) {
          content = 'Rovewire detail unavailable: ' + error.message;
        }).then(function () {
          detailsInFlight.delete(callId);
          if (disposed || content === undefined) return;
          var value = reference.summary + '\n\n' + content;
          var window = eventSource.getSnapshot();
          eventSource.replace(window.entries.map(function (entry) {
            var event = entry.event;
            if (event.type !== 'tool/result' || event.data.message.toolCallId !== callId) return entry;
            var message = Object.assign({}, event.data.message, { content: [{ type: 'text', text: value }] });
            return Object.assign({}, entry, { event: Object.assign({}, event, { data: Object.assign({}, event.data, { message: message }) }) });
          }), false);
        });
      }

      var session = {
        sessionId: sessionId,
        getSnapshot: function () { return sessionState.getSnapshot(); },
        subscribe: function (listener) { return sessionState.subscribe(listener); },
        projections: { faceOf: function (name) { return empty; } },
        beginSubmission: function (input) {
          var requestId = crypto.randomUUID();
          if (!isHostBinding || (!busy && !submission && !sessionState.getSnapshot().running)) {
            submission = { input: input, requestId: requestId };
            if (isHostBinding) reservationTimer = setTimeout(function () {
              if (submission && submission.requestId === requestId) {
                submission = undefined;
                update({ remoteSubmissionError: '附件准备超时，请重试' });
                input.onRetire && input.onRetire({ reason: 'failed' });
              }
            }, 60000);
          }
          return { requestId: requestId, abandon: function () {
            if (submission && submission.requestId === requestId) {
              clearTimeout(reservationTimer);
              submission = undefined;
            }
          } };
        },
        prompt: function (content, mode, signal, requestId) {
          if (busy || sessionState.getSnapshot().running || (isHostBinding && requestId && (!submission || submission.requestId !== requestId))) {
            return Promise.resolve({ ok: false, error: { code: 'rovewire/busy', message: '当前发送尚未完成，请稍后重试', details: {} } });
          }
          var parts = content.filter(function (part) { return part.type !== 'text'; });
          if (parts.length && (!isHostBinding || !sender)) return Promise.resolve(unsupported());
          clearTimeout(reservationTimer);
          var pending = submission && submission.requestId === requestId ? submission : undefined;
          submission = undefined;
          busy = true;
          update({ running: true, promptAttempted: true, lastAgentError: null, remoteSubmissionError: null });
          var prompt = content.filter(function (part) { return part.type === 'text'; }).map(function (part) { return part.text; }).join('\n');
          var id = beginHostSend(prompt, pending && pending.requestId);
          var prepare = Promise.resolve(undefined);
          if (parts.length) {
            activeUpload = new AbortController();
            var upload = activeUpload;
            var uploadSignal = upload.signal;
            var deadline = AbortSignal.timeout(60000);
            var abortUpload = function () { upload.abort(); };
            deadline.addEventListener('abort', abortUpload, { once: true });
            if (signal) {
              if (signal.aborted) abortUpload();
              else signal.addEventListener('abort', abortUpload, { once: true });
            }
            prepare = uploadAttachments(parts, uploadSignal).catch(function (error) {
              throw new Error(uploadSignal.aborted ? '附件上传超时或已取消，请重试' : '附件上传失败：' + error.message);
            }).finally(function () {
              deadline.removeEventListener('abort', abortUpload);
              if (signal) signal.removeEventListener('abort', abortUpload);
            });
          } else if (signal && signal.aborted) {
            prepare = Promise.reject(new Error('发送已取消'));
          }
          return prepare.then(function (refs) {
            activeUpload = undefined;
            if (disposed || (signal && signal.aborted)) throw new Error('远端发送已取消');
            return sendPrompt(prompt || (refs ? 'Please review the attached files.' : ''), id, refs);
          })
            .then(function (result) {
              if (result.status !== 'ok') throw Object.assign(new Error(result.message || 'Remote submission failed'), { code: result.code });
              busy = false;
              applySubmitResult(result, id);
              parts.forEach(function (part) { if (part.type === 'file') stagedFiles.delete(part.receiptId); });
              if (pending) { pending.input.onAccept && pending.input.onAccept(); pending.input.onRetire && pending.input.onRetire({ reason: 'observed', attachments: [] }); }
              return { ok: true, value: { accepted: true } };
            }).catch(function (error) {
              activeUpload = undefined;
              var message = error.code ? error.message + ' (' + error.code + ')' : error.message;
              busy = false;
              discardOptimistic();
              update({ running: isHostBinding && hostSnapshot.running, remoteSubmissionError: message });
              kickHost();
              if (pending && pending.input.onRetire) pending.input.onRetire({ reason: 'failed' });
              return { ok: false, error: { code: 'rovewire/failed', message: error.message, details: {} } };
            }).finally(refreshSubmissions);
        },
        cancel: unsupported, updateQueue: unsupported, rename: unsupported, command: unsupported,
        readAttachment: unsupported, loadOlder: function () { return Promise.resolve(); },
        loadThrough: function () { return Promise.resolve(); }, consumeOlder: function () { return false; },
        submit: function (prompt) {
          if (!prompt || !prompt.trim()) return Promise.reject(new Error('Enter an instruction'));
          if (busy || (isHostBinding && (submission || sessionState.getSnapshot().running))) return Promise.reject(new Error('The previous turn must be resolved first'));
          busy = true;
          update({ running: true, remoteSubmissionError: null });
          var id = beginHostSend(prompt);
          return sendPrompt(prompt, id).then(function (result) {
            if (result.status !== 'ok') throw Object.assign(new Error(result.message || 'Remote submission failed'), { code: result.code });
            busy = false;
            applySubmitResult(result, id);
            return result;
          }).catch(function (error) {
            busy = false;
            discardOptimistic();
            update({ running: isHostBinding && hostSnapshot.running, remoteSubmissionError: error.message });
            kickHost();
            throw error;
          }).finally(refreshSubmissions);
        },
      };
      refreshSubmissions();
      var binding = { sessionId: sessionId, session: session, eventSource: eventSource, ctx: scoped.ctx };
      var remove = sessionBindingAdapter.register(binding);
      function release() {
        if (disposed) return;
        disposed = true;
        activeUpload && activeUpload.abort();
        clearTimeout(reservationTimer);
        if (piFileStagers.get(sessionId) === stageFile) piFileStagers.delete(sessionId);
        stagedFiles.clear();
        clearTimeout(dshWatch);
        clearTimeout(hostWatch);
        try { remove(); } catch (error) { console.error('[rovewire] binding release failed:', error); }
        detailRefs.clear();
        if (scoped.fiber) void scoped.fiber.dispose();
      }
      if (view && view.kind === 'dsh') dshWatch = setTimeout(followDsh, 0);
      else if (view && view.kind === 'host') hostWatch = setTimeout(followHost, 0);
      return {
        sessionId: sessionId, serverId: serverId, sessionRoute: sessionRoute, binding: binding, session: session,
        ready: Promise.resolve(binding), release: release, expandTool: expandTool, project: project,
        submit: session.submit, isHostBinding: isHostBinding, retrySubmission: sender ? retrySubmission : undefined,
        get canSubmit() { return !busy && !sessionState.getSnapshot().running; },
      };
    }

    function unsupported() {
      return { ok: false, error: { code: 'rovewire/unsupported', message: 'This remote session only supports serial text instructions', details: {} } };
    }

    function useStoreValue() {
      return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
    }

    function FooterEntry(props) {
      var snapshot = useStoreValue();
      var wide = props.wide;
      var onClick = function () {
        var activePanel = ctxRef.layout.panelInfo.getSnapshot().activePanelId;
        if (activePanel === REMOTE_PANEL) return;
        if (snapshot.binding) {
          ctxRef.layout.selectPanel(REMOTE_PANEL);
          return;
        }
        // A global panel unmounts the session sidebar. Commit the return to
        // the current conversation before opening its tab in the same click.
        if (activePanel !== null) {
          reactDom.flushSync(function () { ctxRef.layout.selectPanel(null); });
        }
        // A fresh profile can manage remote devices before it has a local workspace.
        if (ctxRef.sidebarRight.mounted.getSnapshot() === undefined) {
          ctxRef.layout.selectPanel(REMOTE_PANEL);
          return;
        }
        ctxRef.sidebarRight.openTab(TAB_KIND);
      };
      return h('button', {
        type: 'button', title: 'Rovewire Connect', 'aria-label': 'Rovewire Connect',
        onClick: onClick,
        style: Object.assign(tokenStyle({
          display: 'flex', alignItems: 'center', gap: 8, width: wide ? '100%' : 40,
          height: 40, padding: wide ? '0 10px' : 0, margin: wide ? '0 0 2px' : '0 auto 2px',
          border: 'none', borderRadius: 'var(--dsw-radius-md, 8px)', background: 'transparent',
          cursor: 'pointer', justifyContent: wide ? 'flex-start' : 'center',
        }), { color: 'var(--dsw-alias-label-secondary)' }),
      },
        h('span', { 'aria-hidden': 'true', style: { fontSize: 16, lineHeight: '16px' } }, '◈'),
        wide ? h('span', { style: { color: 'var(--dsw-alias-label-primary)' } }, 'Rovewire Connect') : null,
      );
    }

    function SectionTabs(props) {
      var snapshot = props.snapshot;
      return h('div', { style: { display: 'flex', alignItems: 'center', gap: 4 } },
        h('button', {
          type: 'button', onClick: function () { store.setPanel('devices'); },
          style: tokenStyle({ padding: '4px 10px', border: 'none', borderRadius: 'var(--dsw-radius-md, 8px)',
            background: snapshot.panel === 'devices' ? 'var(--dsw-alias-interactive-bg-active)' : 'transparent',
            color: snapshot.panel === 'devices' ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-tertiary)',
            cursor: 'pointer', fontWeight: 500 }),
        }, '设备'),
        h('button', {
          type: 'button', disabled: !(snapshot.dshSessions || snapshot.hostSessions), onClick: function () { store.setPanel('workspaces'); },
          style: tokenStyle({ padding: '4px 10px', border: 'none', borderRadius: 'var(--dsw-radius-md, 8px)',
            background: snapshot.panel === 'workspaces' ? 'var(--dsw-alias-interactive-bg-active)' : 'transparent',
            color: 'var(--dsw-alias-label-tertiary)', cursor: (snapshot.dshSessions || snapshot.hostSessions) ? 'pointer' : 'default' }),
        }, '工作空间'),
      );
    }

    function SettingsCard(props) {
      var snapshot = props.snapshot;
      var settings = snapshot.settings;
      if (!settings) return h('div', { style: { padding: 12, color: 'var(--dsw-alias-label-tertiary)' } }, '正在加载设置…');
      var [draft, setDraft] = useState(settings);
      var [confirmFull, setConfirmFull] = useState(false);
      var [ack, setAck] = useState(false);
      useEffect(function () { setDraft(settings); }, [settings]);
      var exposure = draft.workspaceExposure || { mode: 'whitelist', directories: [] };
      var update = function (patch) { setDraft(Object.assign({}, draft, patch)); };
      var changeMode = function (mode) {
        if (mode === 'unrestricted' && exposure.mode !== 'unrestricted') { setAck(false); setConfirmFull(true); return; }
        update({ workspaceExposure: Object.assign({}, exposure, { mode: mode }) });
      };
      var save = function (confirmed) {
        store.saveSettings(draft, confirmed === true).then(function (result) {
          if (result.status === 'confirmation_required') { setAck(false); setConfirmFull(true); return; }
          setConfirmFull(false);
        }, function () {});
      };
      return h('div', { style: { margin: '8px 12px 12px', padding: 12, border: '0.5px solid var(--dsw-alias-border-l3)',
        borderRadius: 'var(--dsw-radius-lg, 12px)', background: 'var(--dsw-alias-bg-layer-1)' } },
        h('div', { style: tokenStyle({ fontWeight: 600, marginBottom: 8 }) }, 'Rovewire 设置'),
        h('label', { style: tokenStyle({ display: 'block', marginBottom: 6 }) }, 'Gateway 模式',
          h('select', { value: draft.gatewayMode, onChange: function (event) { update({ gatewayMode: event.target.value }); },
            style: tokenStyle({ display: 'block', width: '100%', marginTop: 2, padding: 4 }) },
            h('option', { value: 'owned' }, 'owned（本机启动）'),
            h('option', { value: 'attached' }, 'attached（外部托管）'))),
        h('label', { style: tokenStyle({ display: 'block', marginBottom: 6 }) }, 'Replica 目录',
          h('input', { value: draft.replicaPath || '', onChange: function (event) { update({ replicaPath: event.target.value }); },
            placeholder: '留空则仅进程内', style: tokenStyle({ display: 'block', width: '100%', marginTop: 2, padding: 4 }) }),
          h('div', { style: tokenStyle({ marginTop: 2, fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' }) },
            '修改保存后需重启 DSH 才会按新目录重新绑定运行中的 ReplicaStore；当前进程不会热切换。')),
        h('label', { style: tokenStyle({ display: 'block', marginBottom: 6 }) }, '模型偏好',
          h('input', { value: draft.model || '', onChange: function (event) { update({ model: event.target.value }); },
            style: tokenStyle({ display: 'block', width: '100%', marginTop: 2, padding: 4 }) })),
        h('label', { style: tokenStyle({ display: 'block', marginBottom: 6 }) }, '默认权限预设',
          h('select', { value: draft.defaultPresetId, onChange: function (event) { update({ defaultPresetId: event.target.value }); },
            style: tokenStyle({ display: 'block', width: '100%', marginTop: 2, padding: 4 }) },
            snapshot.presets.map(function (preset) { return h('option', { value: preset.id, key: preset.id }, preset.label || preset.id); }))),
        h('div', { style: tokenStyle({ marginTop: 10, marginBottom: 4, fontWeight: 600 }) }, '本地工作区暴露'),
        h('label', { style: tokenStyle({ display: 'block', marginBottom: 6 }) }, '模式',
          h('select', { value: exposure.mode, onChange: function (event) { changeMode(event.target.value); },
            style: tokenStyle({ display: 'block', width: '100%', marginTop: 2, padding: 4 }) },
            h('option', { value: 'whitelist' }, 'Workspace Whitelist（默认）'),
            h('option', { value: 'unrestricted' }, 'Full Access（unrestricted）'))),
        exposure.mode === 'unrestricted' ? h('div', { role: 'alert', style: tokenStyle({ color: 'var(--dsw-alias-state-error-primary)', marginBottom: 6 }) },
          'Full Access 会以宿主用户权限暴露工作区之外的本地文件，必须显式确认。') : null,
        (exposure.directories || []).map(function (entry) {
          return h('div', { key: entry.id, style: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 } },
            h('span', { style: tokenStyle({ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }), title: entry.directory }, entry.label || entry.directory),
            h('button', { type: 'button', onClick: function () { store.removeDirectory(entry.id); }, style: tokenStyle({ border: 'none', background: 'transparent', color: 'var(--dsw-alias-label-tertiary)', cursor: 'pointer' }) }, '移除'));
        }),
        h('button', { type: 'button', onClick: function () { store.addDirectory(); },
          style: tokenStyle({ marginTop: 4, padding: '4px 8px', border: '0.5px solid var(--dsw-alias-border-l3)',
            borderRadius: 'var(--dsw-radius-sm, 6px)', background: 'transparent', cursor: 'pointer' }) }, '+ 添加暴露目录'),
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 10 } },
          h('button', { type: 'button', onClick: function () { save(false); },
            style: tokenStyle({ padding: '5px 12px', border: 'none', borderRadius: 'var(--dsw-radius-md, 8px)',
              background: 'var(--dsw-alias-state-business-primary)', color: '#fff', cursor: 'pointer' }) }, '保存'),
          snapshot.saveState === 'saved' ? h('span', { style: tokenStyle({ color: 'var(--dsw-alias-label-tertiary)' }) }, '已保存') : null),
        confirmFull ? ConfirmOverlay({
          title: '启用 Full Access？', description: '这会把主机用户的完整执行面暴露给已授权对端。目录白名单不再作为安全边界。',
          ack: ack, onAck: setAck, onCancel: function () { setConfirmFull(false); setAck(false); },
          onConfirm: function () {
            var next = Object.assign({}, draft, { workspaceExposure: Object.assign({}, exposure, { mode: 'unrestricted' }) });
            setDraft(next);
            store.saveSettings(next, true).then(function () { setConfirmFull(false); setAck(false); }, function () {});
          },
        }) : null,
      );
    }

    function ConfirmOverlay(props) {
      var content = h('div', { role: 'dialog', 'aria-modal': 'true', style: {
        position: 'fixed', inset: 0, zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center',
        background: 'rgba(0,0,0,0.45)' } },
      h('div', { style: tokenStyle({ width: 380, maxWidth: '90vw', padding: 18, borderRadius: 'var(--dsw-radius-lg, 12px)',
        background: 'var(--dsw-alias-bg-layer-1)', border: '0.5px solid var(--dsw-alias-border-l3)' }) },
        h('div', { style: tokenStyle({ fontWeight: 600, fontSize: 15, marginBottom: 8 }) }, props.title),
        h('div', { style: tokenStyle({ color: 'var(--dsw-alias-label-secondary)', marginBottom: 12 }) }, props.description),
        h('label', { style: tokenStyle({ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 12 }) },
          h('input', { type: 'checkbox', checked: props.ack, onChange: function (event) { props.onAck(event.target.checked); } }),
          '我已了解风险并确认继续'),
        h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8 } },
          h('button', { type: 'button', onClick: props.onCancel, style: tokenStyle({ padding: '5px 12px', border: '0.5px solid var(--dsw-alias-border-l3)', borderRadius: 'var(--dsw-radius-md, 8px)', background: 'transparent', cursor: 'pointer' }) }, '取消'),
          h('button', { type: 'button', disabled: !props.ack, onClick: props.onConfirm,
            style: tokenStyle({ padding: '5px 12px', border: 'none', borderRadius: 'var(--dsw-radius-md, 8px)',
              background: props.ack ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-interactive-bg-active)',
              color: '#fff', cursor: props.ack ? 'pointer' : 'default' }) }, '确认继续'))));
      return createPortal ? createPortal(content, document.body) : content;
    }

    function SessionRow(props) {
      var snapshot = useStoreValue();
      var active = snapshot.activeSessionId === props.session.sessionId;
      var cursor = props.session.confirmedCursor;
      var count = props.session.messageCount;
      var caption = null;
      if (cursor != null) caption = '#' + String(cursor);
      else if (Number.isSafeInteger(count) && count >= 0) caption = count + ' 条';
      return h('button', { type: 'button', title: props.session.sessionId, 'data-rovewire-session-id': props.session.sessionId,
        onClick: function () { store.open(props.session.sessionId).catch(function () {}); },
        style: tokenStyle({
          display: 'flex', alignItems: 'center', gap: 8, width: '100%', padding: '5px 10px', border: 'none',
          borderRadius: 'var(--dsw-radius-md, 8px)', background: active ? 'var(--dsw-alias-interactive-bg-active)' : 'transparent',
          cursor: 'pointer', textAlign: 'left' }),
        onMouseEnter: function (event) { if (!active) event.currentTarget.style.background = 'var(--dsw-alias-interactive-bg-hover)'; },
        onMouseLeave: function (event) { if (!active) event.currentTarget.style.background = 'transparent'; } },
        h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, props.session.title || '未命名远端会话'),
        props.session.pending ? h('span', { title: '远端正在执行', style: { width: 6, height: 6, borderRadius: 3, background: 'var(--dsw-alias-state-business-primary)' } }) : null,
        caption === null ? null : h('span', { style: tokenStyle({ fontSize: 12, color: 'var(--dsw-alias-label-caption)' }) }, caption));
    }

    function NewSessionForm(props) {
      var snapshot = useStoreValue();
      var workspaces = (snapshot.device ? snapshot.device.workspaces : []).filter(function (item) { return item.canCreate !== false; });
      var [workspace, setWorkspace] = useState(workspaces[0] ? workspaces[0].id : '');
      var [preset, setPreset] = useState(snapshot.presets[0] ? snapshot.presets[0].id : '');
      var [confirm, setConfirm] = useState(false);
      var [ack, setAck] = useState(false);
      var create = function (confirmed) {
        var selection = { deviceId: snapshot.device ? snapshot.device.id : '', workspaceId: workspace, presetId: preset };
        store.create(selection, confirmed === true).then(function (result) {
          if (result && result.status === 'confirmation_required') setConfirm(true);
          else props.onDone && props.onDone();
        }, function () {});
      };
      return h('div', { style: { margin: '0 12px 10px', padding: 10, border: '0.5px solid var(--dsw-alias-border-l3)', borderRadius: 'var(--dsw-radius-lg, 12px)' } },
        h('div', { style: tokenStyle({ fontWeight: 600, marginBottom: 8 }) }, '新建远端会话'),
        h('label', { style: tokenStyle({ display: 'block', marginBottom: 6 }) }, '工作区',
          h('select', { value: workspace, onChange: function (event) { setWorkspace(event.target.value); },
            style: tokenStyle({ display: 'block', width: '100%', marginTop: 2, padding: 4 }) },
            workspaces.map(function (item) {
              return h('option', { value: item.id, key: item.id }, item.label || item.id);
            }))),
        snapshot.dshSessions || snapshot.hostSessions ? null : h('label', { style: tokenStyle({ display: 'block', marginBottom: 6 }) }, '权限预设',
          h('select', { value: preset, onChange: function (event) { setPreset(event.target.value); },
            style: tokenStyle({ display: 'block', width: '100%', marginTop: 2, padding: 4 }) },
            snapshot.presets.map(function (item) { return h('option', { value: item.id, key: item.id }, item.label || item.id); }))),
        h('div', { style: { display: 'flex', gap: 8, marginTop: 10 } },
          h('button', { type: 'button', disabled: snapshot.creating || !workspace, onClick: function () { create(false); },
            style: tokenStyle({ padding: '5px 12px', border: 'none', borderRadius: 'var(--dsw-radius-md, 8px)',
              background: 'var(--dsw-alias-state-business-primary)', color: '#fff', cursor: 'pointer' }) }, snapshot.creating ? '创建中…' : '新建会话'),
          h('button', { type: 'button', onClick: props.onCancel,
            style: tokenStyle({ padding: '5px 12px', border: '0.5px solid var(--dsw-alias-border-l3)', borderRadius: 'var(--dsw-radius-md, 8px)', background: 'transparent', cursor: 'pointer' }) }, '取消')),
        confirm ? ConfirmOverlay({
          title: '以 Full Access 创建远端会话？', description: '所选工作区已标记为 unrestricted。远端 Agent 将以宿主权限运行，目录白名单不是安全边界。',
          ack: ack, onAck: setAck, onCancel: function () { setConfirm(false); setAck(false); },
          onConfirm: function () { setConfirm(false); setAck(false); create(true); },
        }) : null,
      );
    }

    function hostStatusText(status) {
      switch (status.kind) {
        case 'unavailable': return '主机会话不可用（host_session_v1 未协商）';
        case 'no_hosts': return '主机会话可用，但未配置主机';
        case 'disabled': return 'Pi 主机已禁用，会话暂不可用';
        case 'unsupported_operation': return 'Pi 主机不支持该操作';
        case 'grant_denied': return '当前工作区未授予该权限';
        case 'session_busy': return 'Pi 会话正忙';
        case 'outcome_unknown': return '执行结果未知，未自动重试';
        default: return '主机会话遇到错误：' + (status.message || status.kind);
      }
    }

    /** Layered status: Gateway and Pi are separate levels, never one "offline". */
    function gatewayLayerText(gateway, pi) {
      if (gateway === 'stopped') return 'Gateway 已停止';
      if (pi === 'disabled') return 'Gateway 已就绪 · Pi 适配器已禁用';
      if (pi === 'unavailable') return 'Gateway 已就绪 · Pi 适配器未连接';
      return 'Gateway 已就绪 · Pi 适配器已连接';
    }

    function GatewayStoppedView(props) {
      var snapshot = props.snapshot;
      var [copied, setCopied] = useState(false);
      var copy = function () {
        if (!snapshot.command) return;
        try {
          navigator.clipboard.writeText(snapshot.command).then(function () { setCopied(true); },
            function () { setCopied(false); });
        } catch (error) { setCopied(false); }
      };
      return h('div', { 'data-gateway-stopped': '', style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0,
        padding: 16, gap: 12, background: 'var(--dsw-alias-bg-base)' } },
        h('div', { style: tokenStyle({ fontWeight: 600, fontSize: 14 }) },
          snapshot.statusLoaded ? 'Gateway 未运行' : '正在检查 Gateway 状态…'),
        h('div', { style: tokenStyle({ color: 'var(--dsw-alias-label-secondary)', lineHeight: '20px' }) },
          'Rovewire Gateway 当前未启动，因此没有设备、会话或操作可显示。启动 Gateway 后点击「查看状态」重新检查。'),
        h('div', { style: { display: 'flex', gap: 8 } },
          h('button', { type: 'button', 'data-gateway-start': '', disabled: snapshot.checking,
            onClick: function () { store.startGateway().catch(function () {}); },
            style: tokenStyle({ padding: '5px 14px', border: 'none', borderRadius: 'var(--dsw-radius-md, 8px)',
              background: 'var(--dsw-alias-state-business-primary)', color: '#fff',
              cursor: snapshot.checking ? 'default' : 'pointer' }) },
            snapshot.checking ? '检查中…' : '启动'),
          h('button', { type: 'button', 'data-gateway-check': '', disabled: snapshot.checking,
            onClick: function () { store.checkStatus().catch(function () {}); },
            style: tokenStyle({ padding: '5px 14px', border: '0.5px solid var(--dsw-alias-border-l3)',
              borderRadius: 'var(--dsw-radius-md, 8px)', background: 'transparent',
              cursor: snapshot.checking ? 'default' : 'pointer' }) }, '查看状态')),
        snapshot.launchNotice ? h('div', { role: 'status', style: tokenStyle({ color: 'var(--dsw-alias-label-secondary)' }) }, snapshot.launchNotice) : null,
        snapshot.launchNotice && snapshot.command
          ? h('div', { style: { display: 'flex', gap: 8, alignItems: 'stretch' } },
              h('code', { 'data-gateway-command': '', title: snapshot.command, style: tokenStyle({
                flex: 1, padding: '6px 8px', borderRadius: 'var(--dsw-radius-sm, 6px)',
                background: 'var(--dsw-alias-bg-layer-1)', border: '0.5px solid var(--dsw-alias-border-l3)',
                fontFamily: 'ui-monospace, monospace', fontSize: 12, overflow: 'auto', whiteSpace: 'pre-wrap' }) }, snapshot.command),
              h('button', { type: 'button', onClick: copy,
                style: tokenStyle({ padding: '5px 10px', border: '0.5px solid var(--dsw-alias-border-l3)',
                  borderRadius: 'var(--dsw-radius-sm, 6px)', background: 'transparent', cursor: 'pointer' }) }, copied ? '已复制' : '复制'))
          : null,
        snapshot.error ? h('div', { role: 'alert', style: tokenStyle({ color: 'var(--dsw-alias-state-error-primary)' }) }, snapshot.error) : null,
      );
    }

    function RemotePanel(props) {
      var snapshot = useStoreValue();
      var [creating, setCreating] = useState(false);
      var [workspacePath, setWorkspacePath] = useState('');
      useEffect(function () { store.refresh(); }, []);
      // A stdio profile has no Gateway to monitor. Reopening the panel reads
      // the profile again after a configuration change.
      var needsSetup = snapshot.gateway === 'unconfigured';
      var waiting = !snapshot.statusLoaded && !snapshot.error;
      var pollStatus = !needsSetup && !waiting;
      useEffect(function () {
        if (!pollStatus) return;
        var timer = setInterval(function () { store.checkStatus().catch(function () {}); }, 3000);
        return function () { clearInterval(timer); };
      }, [pollStatus]);
      if (waiting) {
        return h('div', { role: 'status', style: tokenStyle({ padding: 16 }) }, '正在读取连接配置…');
      }
      if (needsSetup) {
        return h('div', { 'data-gateway-setup': '', style: tokenStyle({ padding: 16, lineHeight: 1.6, overflow: 'auto' }) },
          h('div', { style: { fontSize: 14, fontWeight: 600, marginBottom: 6 } }, '尚未配置 Gateway'),
          h('div', { style: { color: 'var(--dsw-alias-label-secondary)' } },
            '当前插件使用 stdio 模式。要访问远端会话，请在 DSH 的插件配置中将 ',
            h('code', null, 'transport'), ' 设为 ', h('code', null, 'gateway'),
            '，配置网关连接后重新加载插件。'));
      }
      var settings = snapshot.settings;
      var settingsOpen = snapshot.settingsOpen;
      // Stopped Gateway: explanation plus exactly「启动」「查看状态」; no stale
      // device/session/action lists and no endless reconnect indicator.
      if (snapshot.gateway !== 'ready') return h(GatewayStoppedView, { snapshot: snapshot });
      // First load of an attach-only entry: show that the local link is being
      // opened instead of rendering an empty device list while it connects.
      if (snapshot.attach === 'working' || (snapshot.attach === 'required' && snapshot.loading)) {
        return h('div', { 'data-gateway-attaching': '', style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0,
          padding: 16, gap: 10, background: 'var(--dsw-alias-bg-base)' } },
          h('div', { style: tokenStyle({ fontWeight: 600, fontSize: 14 }) }, '正在连接 Gateway…'),
          h('div', { style: tokenStyle({ color: 'var(--dsw-alias-label-secondary)' }) },
            'Gateway 已就绪，正在打开本机连接并读取远端会话。'));
      }
      return h('div', { style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, background: 'var(--dsw-alias-bg-base)' } },
        h('div', { style: { display: 'flex', alignItems: 'center', height: 38, padding: '0 6px 0 12px', gap: 4,
          borderBottom: '0.5px solid var(--dsw-alias-border-l3)', flex: 'none' } },
          h(SectionTabs, { snapshot: snapshot }),
          h('div', { style: { flex: 1 } }),
          snapshot.dshSessions || snapshot.hostSessions ? null : h('button', { type: 'button', title: '设置', 'aria-label': '设置', onClick: function () { store.toggleSettings(); },
            style: iconButtonStyle(false) }, '⚙')),
        settingsOpen ? h(SettingsCard, { snapshot: snapshot }) : null,
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, padding: '8px 12px', flex: 'none' } },
          h('button', { type: 'button', onClick: function () { setCreating(true); },
            style: tokenStyle({ padding: '5px 10px', border: '0.5px solid var(--dsw-alias-border-l3)', borderRadius: 'var(--dsw-radius-md, 8px)',
              background: 'transparent', cursor: 'pointer', fontWeight: 500 }) }, '+ 新建会话'),
          h('button', { type: 'button', title: '刷新', 'aria-label': '刷新', onClick: function () { store.refresh(); }, style: iconButtonStyle(false) }, '⟳'),
          h('div', { style: { flex: 1 } }),
          snapshot.loading ? h('span', { style: tokenStyle({ fontSize: 12, color: 'var(--dsw-alias-label-caption)' }) }, '同步中…') : null),
        snapshot.error ? h('div', { role: 'alert', style: tokenStyle({ color: 'var(--dsw-alias-state-error-primary)', padding: '0 12px 8px' }) }, snapshot.error) : null,
        h('div', { role: 'status', 'data-gateway-layer': snapshot.gateway, 'data-pi-layer': snapshot.pi,
            style: tokenStyle({ margin: '0 12px 8px', padding: '8px 10px', borderRadius: 'var(--dsw-radius-md, 8px)',
              border: '0.5px solid var(--dsw-alias-border-l3)', color: 'var(--dsw-alias-label-secondary)' }) },
            snapshot.dshSessions ? 'Gateway 已就绪 · DSH 主机已连接' : gatewayLayerText(snapshot.gateway, snapshot.pi)),
        snapshot.hostSessions && snapshot.hostStatus && snapshot.hostStatus.kind !== 'ready'
          ? h('div', { role: 'status', 'data-host-status': snapshot.hostStatus.kind,
              style: tokenStyle({ margin: '0 12px 8px', padding: '8px 10px', borderRadius: 'var(--dsw-radius-md, 8px)',
                border: '0.5px solid var(--dsw-alias-border-l3)', color: 'var(--dsw-alias-label-secondary)' }) },
              hostStatusText(snapshot.hostStatus))
          : null,
        snapshot.panel === 'workspaces' ? h('input', { type: 'search', value: workspacePath, placeholder: '按工作区路径查找',
          'aria-label': '按工作区路径查找', onChange: function (event) { setWorkspacePath(event.target.value); },
          style: tokenStyle({ margin: '0 12px 8px', padding: 5 }) }) : null,
        creating ? h(NewSessionForm, { onCancel: function () { setCreating(false); }, onDone: function () { setCreating(false); } }) : null,
        h('div', { style: { flex: 1, minHeight: 0, overflow: 'auto', padding: '4px 8px 12px' } },
          snapshot.device ? h('div', { style: { marginTop: 4 } },
            h('div', { style: tokenStyle({ display: 'flex', alignItems: 'center', gap: 6, padding: '4px 10px',
              color: 'var(--dsw-alias-label-secondary)', fontWeight: 600 }) },
              h('span', { style: { width: 6, height: 6, borderRadius: 3, background: 'var(--dsw-alias-state-business-primary)' } }),
              snapshot.device.label || snapshot.device.id),
            (snapshot.device.workspaces || []).filter(function (workspace) {
              return snapshot.panel !== 'workspaces' || (workspace.label || workspace.id).toLowerCase().includes(workspacePath.trim().toLowerCase());
            }).map(function (workspace) {
              var rows = snapshot.sessions.filter(function (session) { return session.workspaceId === workspace.id; });
              return h('div', { key: workspace.id, style: { marginTop: 4 } },
                h('div', { style: tokenStyle({ padding: '4px 10px', fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' }) },
                  workspace.label || workspace.id,
                  workspace.mode === 'unrestricted' ? h('span', { style: { marginLeft: 6, color: 'var(--dsw-alias-state-error-primary)' } }, 'Full Access') : null,
                  snapshot.hostSessions ? h('span', {
                    'data-host-can-continue': String(workspace.canContinue !== false),
                    'data-host-can-create': String(workspace.canCreate !== false),
                    style: { marginLeft: 6, color: 'var(--dsw-alias-label-caption)' },
                  }, (workspace.canContinue !== false ? '可续接' : '不可续接') + ' · ' + (workspace.canCreate !== false ? '可新建' : '禁止新建')) : null),
                rows.length === 0
                  ? h('div', { style: tokenStyle({ padding: '3px 10px', fontSize: 12, color: 'var(--dsw-alias-label-dimmed, var(--dsw-alias-label-tertiary))' }) }, '暂无远端会话')
                  : rows.map(function (session) { return h(SessionRow, { key: session.sessionId, session: session }); }));
            })) : h('div', { 'data-host-offline': snapshot.pi === 'unavailable' || snapshot.pi === 'disabled' ? snapshot.pi : '',
              style: tokenStyle({ padding: 12, color: 'var(--dsw-alias-label-tertiary)' }) },
              snapshot.pi === 'disabled' ? 'Pi 适配器已禁用。启用后点击「刷新」重新检查。'
                : snapshot.pi === 'unavailable' ? 'Gateway 已就绪，但 Pi 适配器未连接。启动 Pi 适配器后点击「刷新」重新检查。'
                  : '未配置远端设备。请在设置中配置。'),
        ),
        snapshot.notice ? h('div', { style: tokenStyle({ padding: '4px 12px', fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' }) }, snapshot.notice) : null,
      );
    }

    function RemotePermissionControl(props) {
      var snapshot = useStoreValue();
      var permission = snapshot.permission;
      var [open, setOpen] = useState(false);
      var [confirmPreset, setConfirmPreset] = useState(null);
      var [ack, setAck] = useState(false);
      if (!snapshot.binding || !permission) return null;
      var pick = function (preset) {
        setOpen(false);
        if (preset.id === permission.currentPresetId) return;
        var full = preset.profile && preset.profile.permissions && preset.profile.permissions.workspace_write;
        if (full) { setAck(false); setConfirmPreset(preset); return; }
        store.selectPermission(preset.id, false);
      };
      return h('div', { style: { position: 'relative' } },
        h('button', { type: 'button', disabled: props.locked, onClick: function () { setOpen(!open); },
          style: tokenStyle({ display: 'inline-flex', alignItems: 'center', gap: 4, padding: '3px 8px', border: 'none',
            borderRadius: 'var(--dsw-radius-md, 8px)', background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
            cursor: 'pointer', opacity: props.locked ? 0.5 : 1 }) },
          permission.mode === 'full-access' ? '完全权限' : '标准模式',
          h('span', { 'aria-hidden': 'true', style: { fontSize: 10 } }, '▾')),
        open ? h('div', { role: 'menu', style: tokenStyle({ position: 'absolute', bottom: '100%', left: 0, marginBottom: 4,
          minWidth: 140, padding: 4, background: 'var(--dsw-alias-bg-layer-1)', border: '0.5px solid var(--dsw-alias-border-l3)',
          borderRadius: 'var(--dsw-radius-md, 8px)', boxShadow: 'var(--dsw-elevation-prominent, 0 6px 20px rgba(0,0,0,.18))', zIndex: 20 }) },
          permission.presets.map(function (preset) {
            var full = preset.profile && preset.profile.permissions && preset.profile.permissions.workspace_write;
            return h('button', { type: 'button', key: preset.id, role: 'menuitemradio', 'aria-checked': preset.id === permission.currentPresetId,
              onClick: function () { pick(preset); },
              style: tokenStyle({ display: 'block', width: '100%', padding: '5px 8px', border: 'none', borderRadius: 'var(--dsw-radius-sm, 6px)',
                background: preset.id === permission.currentPresetId ? 'var(--dsw-alias-interactive-bg-active)' : 'transparent',
                textAlign: 'left', cursor: 'pointer' }) },
              (preset.label || preset.id) + (full ? ' · Full Access' : ''));
          })) : null,
        confirmPreset ? ConfirmOverlay({
          title: '切换到完全权限？', description: '这会把当前远端会话的权限投影切换为 Full Access。远端内核仍会在提交时校验策略；此构建不会把该选择写入已创建的 Core 会话。',
          ack: ack, onAck: setAck, onCancel: function () { setConfirmPreset(null); setAck(false); },
          onConfirm: function () { var preset = confirmPreset; setConfirmPreset(null); setAck(false); store.selectPermission(preset.id, true); },
        }) : null,
      );
    }

    var MANAGEMENT_WIDTH = 360;
    var MIN_CHAT_WIDTH = 320;

    // A docked sidebar can narrow the panel without resizing the window.
    function sessionLayout(width, previous) {
      if (width <= 0) return previous;
      if (width >= MANAGEMENT_WIDTH + MIN_CHAT_WIDTH) return 'split';
      return previous === 'sessions' ? 'sessions' : 'chat';
    }

    function useRemoteLayout(panelRef, binding) {
      var [layout, setLayout] = useState('chat');
      React.useLayoutEffect(function () {
        var panel = panelRef.current;
        if (!panel) return;
        // Only a successful open or create replaces the binding. Keep the
        // picker visible while a request is pending or has failed.
        setLayout(sessionLayout(panel.getBoundingClientRect().width, 'chat'));
        var observer = new ResizeObserver(function (entries) {
          var width = entries[0].contentRect.width;
          setLayout(function (previous) { return sessionLayout(width, previous); });
        });
        observer.observe(panel);
        return function () { observer.disconnect(); };
      }, [binding]);
      return [layout, setLayout];
    }

    function RemoteSessionHeader(props) {
      var split = props.layout === 'split';
      var expanded = props.layout === 'sessions';
      var chinese = /^zh\b/i.test(document.documentElement.lang || navigator.language);
      var label = chinese ? '远端会话' : 'Remote sessions';
      return h('header', { 'data-window-drag': '', style: {
        display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, minHeight: split ? 76 : 48,
        padding: split ? '10px 20px 0' : '0 12px 0 16px', boxSizing: 'border-box',
        borderBottom: '0.5px solid var(--dsw-alias-border-l3)',
      } },
        h('span', { title: props.title, style: tokenStyle({
          fontWeight: 500, fontSize: 14, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        }) }, props.title),
        split ? h('span', { title: 'This conversation is a replica of a remote Session', style: tokenStyle({
          display: 'inline-flex', flexShrink: 0, alignItems: 'center', height: 18, padding: '0 6px', fontSize: 11,
          fontWeight: 600, letterSpacing: 0.2, borderRadius: 9, border: '0.5px solid var(--dsw-alias-border-l3)',
          color: 'var(--dsw-alias-label-secondary)', background: 'var(--dsw-alias-bg-layer-1)',
        }) }, 'Remote') : h('button', {
          ref: props.buttonRef, type: 'button', 'aria-expanded': expanded, onClick: props.toggle,
          style: tokenStyle({ display: 'inline-flex', alignItems: 'center', gap: 6, marginLeft: 'auto',
            flexShrink: 0, minHeight: 44, padding: '0 4px', border: 'none', background: 'transparent',
            color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer', WebkitAppRegion: 'no-drag' }),
        }, label,
          h('svg', { 'aria-hidden': true, width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none' },
            h('path', { d: expanded ? 'M3 10L8 5L13 10' : 'M3 6L8 11L13 6',
              stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }))));
    }

    function RemoteMain(props) {
      var snapshot = useStoreValue();
      var binding = snapshot.binding;
      var frameRef = useRef(null);
      var panelRef = useRef(null);
      var buttonRef = useRef(null);
      var [layout, setLayout] = useRemoteLayout(panelRef, binding);
      useEffect(function () {
        if (!binding || !frameRef.current) return;
        var observer = new MutationObserver(function (records) {
          records.forEach(function (record) {
            var element = record.target;
            if (!element || element.getAttribute('aria-expanded') !== 'true') return;
            var row = element.closest('[data-tool]');
            if (row) row = row.closest('[data-chat-call-id]');
            if (!row && element.closest) row = element.closest('[data-chat-call-id]');
            if (row) binding.expandTool(row.getAttribute('data-chat-call-id'));
          });
        });
        observer.observe(frameRef.current, { subtree: true, attributes: true, attributeFilter: ['aria-expanded'] });
        return function () { observer.disconnect(); };
      }, [binding]);
      if (!binding) {
        return h('section', { 'data-rovewire-management': '', 'aria-label': 'Rovewire Connect', style: {
          display: 'flex', flexDirection: 'column', height: '100%', minWidth: 0,
          width: '100%', maxWidth: 640, margin: '0 auto',
        } },
          h('h1', { style: tokenStyle({ fontSize: 18, fontWeight: 600, margin: '24px 12px 12px' }) }, 'Rovewire Connect'),
          h('div', { style: { flex: 1, minHeight: 0 } }, h(RemotePanel, { embedded: true })));
      }
      var split = layout === 'split';
      var browsing = layout === 'sessions';
      var summary = snapshot.sessions.find(function (row) { return row.sessionId === binding.serverId; });
      var management = h('aside', {
        'data-rovewire-management': '',
        style: { display: split || browsing ? 'flex' : 'none', flexDirection: 'column', minHeight: 0, minWidth: 0,
          gridColumn: split ? 2 : 1, gridRow: split ? '1 / 3' : 2,
          borderLeft: split ? '0.5px solid var(--dsw-alias-border-l3)' : 'none' },
      }, h(RemotePanel, { embedded: true }));
      // Keep both subtrees mounted so switching panels preserves drafts and filters.
      return h('div', {
        ref: panelRef,
        'data-rovewire-layout': layout,
        onKeyDown: function (event) {
          if (!browsing || event.key !== 'Escape' || event.defaultPrevented || !event.currentTarget.contains(event.target)) return;
          event.stopPropagation();
          setLayout('chat');
          buttonRef.current.focus();
        },
        style: {
          display: 'grid', gridTemplateColumns: split ? 'minmax(0, 1fr) ' + MANAGEMENT_WIDTH + 'px' : 'minmax(0, 1fr)',
          gridTemplateRows: 'auto minmax(0, 1fr)', height: '100%', minHeight: 0, minWidth: 0,
          overflow: 'hidden', background: 'var(--dsw-alias-bg-base)',
        },
      },
        h(RemoteSessionHeader, { title: summary ? summary.title : 'Rovewire', layout: layout, buttonRef: buttonRef,
          toggle: function () { setLayout(browsing ? 'chat' : 'sessions'); } }),
        h('div', { style: { display: browsing ? 'none' : 'flex', gridColumn: 1, gridRow: 2,
          flexDirection: 'column', minWidth: 0, minHeight: 0 } },
          h(RemoteSubmissionNotice, { binding: binding }),
          snapshot.hostSessions && ((snapshot.hostDraft && snapshot.hostDraft.length) || (snapshot.hostRunningTools && snapshot.hostRunningTools.length))
            ? h('div', { 'data-host-live': '', style: tokenStyle({ display: 'flex', flexDirection: 'column', gap: 4,
                padding: '8px 20px', flexShrink: 0, maxHeight: '25%', overflowY: 'auto', borderBottom: '0.5px solid var(--dsw-alias-border-l3)',
                background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-secondary)', fontSize: 13 }) },
                (snapshot.hostDraft || []).map(function (draft) {
                  return h('div', { key: draft.attemptId + '/' + draft.kind, 'data-host-draft': '', 'data-attempt': draft.attemptId, 'data-kind': draft.kind,
                    style: tokenStyle({ whiteSpace: 'pre-wrap' }) }, draft.kind === 'reasoning' ? '思考：' + draft.text : draft.text);
                }),
                (snapshot.hostRunningTools || []).map(function (tool) {
                  return h('div', { key: tool.attemptId + '/' + tool.toolCallId, 'data-host-running-tool': '', 'data-status': tool.status || 'running',
                    'data-tool-call-id': tool.toolCallId, style: tokenStyle({ display: 'flex', alignItems: 'center', gap: 6 }) },
                    h('span', { style: tokenStyle({ display: 'inline-block', width: 8, height: 8, borderRadius: 4,
                      background: 'var(--dsw-alias-state-business-primary)' }) }),
                    '运行中工具：' + (tool.summary || ''));
                }))
            : null,
          h('div', { ref: frameRef, style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' } },
            h(props.SessionProvider, { session: binding }, props.renderSlot(REMOTE_SLOT, {}))),
        ),
        management,
      );
    }

    function RemoteSubmissionNotice(props) {
      var binding = props.binding;
      var state = useSyncExternalStore(binding.session.subscribe, binding.session.getSnapshot, binding.session.getSnapshot);
      var error = state.remoteSubmissionError || state.dshSubmissionError || state.dshRetryError || state.lastAgentError;
      var pending = state.savedDshSubmissions || [];
      if (!error && pending.length === 0) return null;
      return h('div', { 'data-rovewire-pending-submissions': '', style: tokenStyle({
        padding: '8px 20px', maxHeight: 160, overflowY: 'auto',
      }) }, error ? h('div', { role: 'alert' }, error) : null,
      pending.map(function (entry) {
        return h('div', { key: entry.requestId, style: { display: 'flex', alignItems: 'center', gap: 8 } },
          h('span', { title: entry.prompt, style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, entry.prompt),
          h('button', { type: 'button', disabled: state.retryingDshSubmission === true,
            onClick: function () { void binding.retrySubmission(entry.requestId); } }, binding.isHostBinding ? '恢复 Pi 提交' : '重试待确认提交'));
      }));
    }

    function RemoteConversation(props) {
      // The pinned native Conversation only pins the composer and lets the
      // transcript grow when the body sits under a `.root[data-phase=active]`
      // (or an embedded body). This lab renders the `conversation.content`
      // factory directly, so those descendant rules never match and a tall,
      // expanded tool card leaves the static composer floating mid-transcript.
      // Re-apply exactly the two active-phase rules, scoped to the remote pane.
      var nativeSeatCss = [
        '[data-rovewire-native-chat] [data-conversation-content][data-content-phase="active"] [class*="_viewArea"]'
          + '{flex:1 0 auto;min-height:auto;}',
        '[data-rovewire-native-chat] [data-conversation-content][data-content-phase="active"] [data-composer-seat]'
          + '{position:sticky;bottom:0;margin-top:auto;z-index:9;overflow-anchor:none;'
          + 'background:linear-gradient(180deg,color-mix(in srgb,var(--dsw-alias-bg-base) 0%,transparent) 0px,var(--dsw-alias-bg-base) 36px);}',
      ].join('\n');
      var seatFrame = useRef(null);
      // Fail loudly if a future pinned build renames the hashed View Area class
      // or otherwise stops applying the active-phase seat rules: the composer
      // would silently drift mid-transcript again.
      useEffect(function () {
        var frame = seatFrame.current;
        if (!frame) return;
        var seat = frame.querySelector('[data-composer-seat]');
        if (seat && window.getComputedStyle(seat).position !== 'sticky') {
          console.error('[rovewire] remote composer seat is not sticky; the native active-phase layout fix did not apply. '
            + 'viewArea present=' + Boolean(frame.querySelector('[class*="_viewArea"]')));
        }
      });
      return h('div', { ref: seatFrame, 'data-rovewire-native-chat': '', style: { display: 'flex', flexDirection: 'column', minHeight: 0, height: '100%', overflow: 'hidden' } },
        h('style', {}, '[data-rovewire-native-chat] [data-composer-card] button[class*="_trigger"][aria-haspopup="menu"][aria-busy] { display: none !important; }'),
        h('style', { 'data-rovewire-native-seat': '' }, nativeSeatCss),
        props.renderFactorySlot('conversation.content', { variant: 'main', phase: 'active', hero: false }, {
          slots: { views: function (localProps) { return localProps.renderSlot('conversation.session', { view: 'chat' }); } },
        }),
      );
    }

    var ctxRef = null;
    var sessionBindingAdapter = null;

    return {
      inject: ['slots', 'sessions', 'sidebarRightTabs', 'sidebarRight', 'layout', 'uiWorkspace', 'uiSession', 'inputTriggers'],
      apply: function (ctx) {
        ctxRef = ctx;
        sessionBindingAdapter = installSessionBindingAdapter(ctx);
        if (sessionBindingAdapter === null) {
          // No public hook and no compatible accessor surface: keep the
          // ordinary local Session untouched and leave the panel unavailable.
          console.warn('[rovewire] external Session binding adapter unavailable; three-column UI disabled');
          return;
        }
        store = createRemoteStore(ctx);
        var inputTriggers = ctx.get('inputTriggers');
        if (inputTriggers) {
          ctx.effect(function () {
            var dispose = registerPiInputSources(inputTriggers, function () { return store.binding; });
            return function () { dispose.forEach(function (release) { release(); }); };
          });
        }
        ctx.inject(['fileUpload'], function (scope) {
          scope.effect(function () { return installPiFileStaging(scope); }, 'rovewire: Pi draft file staging');
        });
        ctx.effect(function () {
          return function () { try { store.dispose(); } catch (error) { console.error('[rovewire] dispose failed:', error); } };
        }, 'rovewire: remote store');
        ctx.effect(function () { return ctx.sidebarRightTabs.register({
          id: TAB_ID, kind: TAB_KIND, keepMounted: true,
          title: function () { return 'Rovewire'; },
          guide: [{ id: TAB_KIND, order: 80, title: function () { return 'Rovewire'; },
            description: function () { return '远端设备与远端会话管理'; } }],
        }); }, 'rovewire: right tab type');
        ctx.effect(function () { return ctx.slots.inject('sidebar.footer.action', function () {
          return ctx.slots.register({ name: 'sidebar.footer.action', id: 'rovewire-connect', order: 10, label: function () { return 'Rovewire Connect'; } }, FooterEntry);
        }); }, 'rovewire: sidebar footer');
        ctx.effect(function () { return ctx.slots.inject('sidebar.right.pane.tab', function () {
          return ctx.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID }, RemotePanel);
        }); }, 'rovewire: right tab body');
        ctx.effect(function () { return ctx.slots.inject('main', function () {
          return ctx.slots.register({ name: 'main', key: REMOTE_PANEL, children: { 'rovewire.remote.session': { kind: 'single', scope: 'session' } } }, RemoteMain);
        }); }, 'rovewire: remote main panel');
        ctx.effect(function () { return ctx.slots.inject(REMOTE_SLOT, function () {
          return ctx.slots.register({ name: REMOTE_SLOT }, RemoteConversation);
        }); }, 'rovewire: native conversation');
        ctx.effect(function () {
          var unsubscribe = ctx.uiSession.adapter.current.subscribe(function () {
            if (store && store.getSnapshot().activeSessionId !== undefined) store.localSessionSelected();
          });
          return unsubscribe;
        }, 'rovewire: local session switch');
        // A new local draft may have no Session id yet, but selecting it still
        // returns the main column to the native Conversation; release the remote
        // binding and composer shadows when that panel selection becomes null.
        ctx.effect(function () {
          var panelInfo = ctx.layout.panelInfo;
          var unsubscribe = panelInfo.subscribe(function () {
            var info = panelInfo.getSnapshot ? panelInfo.getSnapshot() : undefined;
            if (info && !info.activePanelId && store && store.getSnapshot().activeSessionId !== undefined) store.localSessionSelected();
          });
          return unsubscribe;
        }, 'rovewire: local panel switch');
      },
    };
  },
});
