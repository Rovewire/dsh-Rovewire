# Host interface requests for Rovewire Connect

P2G confirms the DSH bundle patch format and Cordis lifecycle and configuration
exports. It uses the existing request store and the plugin-owned FileReplicaStore
when a replica directory is supplied. Public DSH references for the
[bundle manifest](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/cli/reference/README.md),
[configuration](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/config.md),
[browser module loading](https://deepseek-harness.github.io/deepseek-harness/en/reference/subsystems/client-modules),
[slots](https://deepseek-harness.github.io/deepseek-harness/en/reference/subsystems/slots),
and [Conversation assembly](https://deepseek-harness.github.io/deepseek-harness/en/reference/subsystems/conversation)
describe package registration, built-in views, and composition. A static check
of the available `@deepseek-ai/dsh@0.1.0-rc.6` public package declarations
found the components below, with the integration gaps described here.

Run the reproductions in a checkout of this bundle using
`npm test`. `tests/minimal-ui.test.ts` uses an isolated Cordis context,
the mock host, and a scripted Gateway. No running DSH profile is required.

## 1. Navigation, Host bridge, and native Conversation source

The pinned 0.2.2-rc.3 Web lab demonstrates the native path with a
disposable Controller adapter and the public Sidebar and Slot contracts.
The follow-up request is to expose foreign binding registration and a
tool disclosure callback as supported host APIs. See
[the native right-sidebar lab](r1-native-dsh-lab.md).

**Reproduction.** Mount the mock host, open Rovewire Connect, and create a
Session. The fixture returns an empty confirmed Conversation until the first
turn is explicitly submitted. Replacement of the mock needs a supported
Host bridge for the authenticated actions and a browser navigation entry that
opens a dedicated view. The documented client modules and slots expose
placement and presentation. The Conversation package exposes rows and a
composer tied to DSH's Session binding. The public surface checked here does
not provide a complete out-of-tree binding of a replica-owned Session and
composer to those components, or a documented bundle registration path for
the corresponding authenticated Host actions.

**Request.** Provide a typed, disposable navigation contribution with an
authenticated Host action provider for New Session, submit, recover, replay,
and detail. Provide a native Conversation renderer input for external,
confirmed rows and a caller-owned composer action that never writes to a
local Session. The provider needs to deliver action failures and current
connection state. Expansion should call the detail action with the selected
confirmed row, and the renderer must treat summary/detail data as text.
Cover one empty Session and two serial turns without creating a DSH local
Session record or invoking its normal submit path. The plugin boundary is
`RovewireConnectHost`, `NewSessionScreen`, and `RemoteConversation`.

## 2. Correlated executor scope and enforced workspace policy

**Reproduction.** Send a local lifecycle event, a mismatched remote pair, and
the admitted remote pair through the mock gate. Only the admitted pair
invokes the ingress callback. The public Session declarations expose DSH's
own Session and request metadata. There is no confirmed supported lifecycle
surface for carrying the Rovewire Request ID and remote Session binding
through all executor callbacks, nor a qualified enforcement capability for
that external invocation in this DSH host.

**Request.** Expose a typed, per-invocation host adapter hook with immutable
correlation established before execution and carried through durable
publication and terminal handling. Give it a workspace scope and explicit
policy-enforcement result for the effective agent profile. Prove that an
ordinary local Session produces zero Rovewire calls and an admitted remote
invocation can project its own events. The plugin boundaries are
`RemoteLifecycleGate` and `WorkspacePolicyHost`. The frozen Native API
defines requester calls. The executor needs its separately supported ingress
adapter.

## 3. Managed Gateway attachment for manifest-only configuration

**Reproduction.** Enable `gatewayMode: attached` in the manifest-loaded
plugin without an attachment adapter. Activation fails before opening storage
or a Gateway link. Re-enable through the factory with the mock attachment.
Disposal detaches the link and the shared Gateway survives.

**Request.** Supply an authenticated, externally managed Gateway attachment
through a supported composition entry or bundle service. Its contract is
`GatewayAttach`: open one bounded stream per exchange, expose the
authenticated endpoint identity when available, and detach on disposal
without stopping the shared process. Owned mode uses a configured executable
and already works through the normal plugin entry point.
