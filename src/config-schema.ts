import Schema from '@deepseek-ai/schemastery';
import { AGENT_PROFILE_SCHEMA, FULL_ACCESS_WARNING, READ_ONLY_PRESET } from './workspace-policy.js';

export const SELECTION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const id = () => Schema.string().pattern(SELECTION_ID).required();
const text = () => Schema.string().min(1);
const mode = () => Schema.union(['whitelist', 'unrestricted']).default('whitelist')
  .description('Workspace Whitelist (default) or Full Access. ' + FULL_ACCESS_WARNING);
const ceiling = () => Schema.object({
  software: text().default('dsh'),
  workspaceWrite: Schema.boolean().default(false),
  network: Schema.boolean().default(false),
});

const profile = Schema.object({
  schema: Schema.const(AGENT_PROFILE_SCHEMA).required(),
  software: text().required(),
  permissions: Schema.object({
    workspace_write: Schema.boolean().required(),
    network: Schema.boolean().required(),
    approval_policy: Schema.const('never').required(),
  }).required(),
});

export const Config = Schema.object({
  transport: Schema.union(['stdio', 'gateway']).default('stdio'),
  command: Schema.string().description('R0 probe command. Defaults to the packaged Android probe.'),
  args: Schema.array(Schema.string()),
  cwd: text(),
  env: Schema.dict(Schema.string()),
  storage: Schema.union(['auto', 'memory', 'file', 'cordis-kv']).default('auto'),
  storagePath: text(),
  backendName: text().default('json'),
  requesterId: Schema.string().pattern(/^[0-9a-f]{64}$/),
  requestTimeoutMs: Schema.natural().min(1).max(600_000).default(15_000),
  capabilities: Schema.union([Schema.array(Schema.string())]),
  gatewayMode: Schema.union(['owned', 'attached']).default('owned'),
  remoteDshSessions: Schema.boolean().default(false).description('Use the authenticated DSH session catalog and executor on the peer.'),
  hostSessionR2: Schema.boolean().default(false).description('Offer optional host session revision 2 for a qualified Gateway.'),
  hostSessions: Schema.boolean().default(false).description('Offer the optional host_session_v1 capability (dsh2pi Pi host sessions). Never required; absent when disabled.'),
  gatewayCommand: text().description('Required in owned Gateway mode.'),
  gatewayArgs: Schema.array(Schema.string()),
  identity: Schema.string().pattern(/^[0-9a-f]{64}$/),
  replicaPath: text().description('Directory for the confirmed Session replica and verified detail cache.'),
  gatewayStatusPath: text().description('Read-only Gateway status registry the sidebar checks; it is never spawned or connected by a status read.'),
  gatewayDataDir: text().description('Directory holding gateway.lock; the sidebar probes the Gateway control endpoint read-only and never starts a process.'),
  gatewayStartCommand: text().description('Official terminal command shown while the Gateway is stopped. Display only, never executed by the browser.'),
  gatewayStartArgs: Schema.array(Schema.string()),
  gatewayAttachOnly: Schema.boolean().default(false).description('The configured gatewayCommand only attaches to an existing Gateway; a status read may open the link.'),
  device: Schema.union([Schema.object({
    id: id(),
    label: text(),
    workspaces: Schema.array(Schema.object({
      id: id(),
      label: text(),
      mode: mode(),
      ceiling: ceiling(),
    })).required(),
  })]).description('Target of the configured Gateway and its explicitly configured workspace IDs.'),
  workspaceExposure: Schema.object({
    mode: mode(),
    directories: Schema.array(Schema.object({
      id: id(),
      directory: text().required(),
    })),
    ceiling: ceiling(),
  }).description('Local workspace exposure policy. A host adapter must enforce it before execution.'),
  permissionPresets: Schema.union([Schema.array(Schema.object({
    id: id(),
    label: text(),
    profile: profile.required(),
  }))]).description('Agent Software Profiles. Defaults to ' + READ_ONLY_PRESET.label + '.'),
});
