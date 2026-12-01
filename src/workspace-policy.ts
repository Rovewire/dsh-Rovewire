import { realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { isRecord, isNonEmptyString } from './json.js';

export const AGENT_PROFILE_SCHEMA = 'roverire.agent-profile.v1';
export const FULL_ACCESS_WARNING =
  'Full Access allows the agent and its tools to access files outside the selected workspace with the host user’s permissions.';

export type WorkspaceMode = 'whitelist' | 'unrestricted';

export interface AgentProfile {
  readonly schema: typeof AGENT_PROFILE_SCHEMA;
  readonly software: string;
  readonly permissions: {
    readonly workspace_write: boolean;
    readonly network: boolean;
    readonly approval_policy: 'never';
  };
}

export interface ProfileCeiling {
  readonly software?: string;
  readonly workspaceWrite?: boolean;
  readonly network?: boolean;
}

export interface WorkspaceExposure {
  readonly mode?: WorkspaceMode;
  readonly directories?: readonly { readonly id: string; readonly directory: string }[];
  readonly ceiling?: ProfileCeiling;
}

export interface RemoteDevice {
  readonly id: string;
  readonly label?: string;
  readonly workspaces: readonly RemoteWorkspace[];
}

export interface RemoteWorkspace {
  readonly id: string;
  readonly label?: string;
  readonly mode?: WorkspaceMode;
  readonly ceiling?: ProfileCeiling;
}

export interface AgentPermissionPreset {
  readonly id: string;
  readonly label?: string;
  readonly profile: AgentProfile;
}

export const READ_ONLY_PRESET: AgentPermissionPreset = {
  id: 'read-only',
  label: 'Read only',
  profile: {
    schema: AGENT_PROFILE_SCHEMA,
    software: 'dsh',
    permissions: { workspace_write: false, network: false, approval_policy: 'never' },
  },
};

export interface FullAccessConsent {
  readonly scope: 'create-session' | 'expose-workspace';
  readonly workspaceId: string;
  readonly deviceId?: string;
  readonly warning: typeof FULL_ACCESS_WARNING;
}

export type ConfirmFullAccess = (notice: FullAccessConsent) => Promise<boolean>;

export class WorkspacePolicyError extends Error {
  readonly code = 'grant_denied';
}

export async function requireFullAccessConsent(
  mode: WorkspaceMode,
  notice: Omit<FullAccessConsent, 'warning'>,
  confirm?: ConfirmFullAccess,
): Promise<void> {
  if (mode === 'unrestricted' && (await confirm?.({ ...notice, warning: FULL_ACCESS_WARNING })) !== true) {
    throw new WorkspacePolicyError('Full Access requires explicit confirmation');
  }
}

/** Reject unknown profile semantics before calling the Gateway or a host executor. */
export function validateProfile(value: unknown, ceiling?: ProfileCeiling): AgentProfile {
  if (!isRecord(value) || value.schema !== AGENT_PROFILE_SCHEMA || !isNonEmptyString(value.software)
      || Object.keys(value).some((key) => !['schema', 'software', 'permissions'].includes(key))) {
    throw new WorkspacePolicyError('Expected a supported roverire.agent-profile.v1 profile');
  }
  const permissions = value.permissions;
  if (!isRecord(permissions) || typeof permissions.workspace_write !== 'boolean'
      || typeof permissions.network !== 'boolean' || permissions.approval_policy !== 'never'
      || Object.keys(permissions).some((key) => !['workspace_write', 'network', 'approval_policy'].includes(key))) {
    throw new WorkspacePolicyError('Unsupported Agent Software Profile permissions');
  }
  if (ceiling !== undefined && (value.software !== (ceiling.software ?? 'dsh')
      || (permissions.workspace_write && ceiling.workspaceWrite !== true)
      || (permissions.network && ceiling.network !== true))) {
    throw new WorkspacePolicyError('Agent Software Profile exceeds the workspace policy');
  }
  return {
    schema: AGENT_PROFILE_SCHEMA,
    software: value.software,
    permissions: {
      workspace_write: permissions.workspace_write,
      network: permissions.network,
      approval_policy: 'never',
    },
  };
}

export interface WorkspaceExecution {
  readonly workspaceId: string;
  readonly directory: string;
  readonly mode: WorkspaceMode;
  readonly profile: AgentProfile;
}

/** Implemented by the executor adapter that can enforce the exact execution policy. */
export interface WorkspacePolicyHost {
  canEnforce(execution: WorkspaceExecution): Promise<boolean>;
  confirmFullAccess?: ConfirmFullAccess;
}

/** Gate an explicitly configured local root before handing it to the executor. */
export async function authorizeWorkspace(
  exposure: WorkspaceExposure,
  workspaceId: string,
  requestedProfile: unknown,
  host: WorkspacePolicyHost,
): Promise<WorkspaceExecution> {
  const selected = exposure.directories?.find((workspace) => workspace.id === workspaceId);
  if (selected === undefined || !isAbsolute(selected.directory)) {
    throw new WorkspacePolicyError('Workspace is outside the configured exposure');
  }
  const profile = validateProfile(requestedProfile, exposure.ceiling ?? {});
  const mode = exposure.mode ?? 'whitelist';
  if (mode !== 'whitelist' && mode !== 'unrestricted') {
    throw new WorkspacePolicyError('Unsupported workspace exposure mode');
  }
  let directory: string;
  try {
    directory = await realpath(selected.directory);
    if (!(await stat(directory)).isDirectory()) throw new Error('Expected a directory');
  } catch {
    throw new WorkspacePolicyError('The exposed workspace directory is unavailable');
  }
  const execution = { workspaceId, directory, mode, profile };
  if (await host.canEnforce(execution) !== true) {
    throw new WorkspacePolicyError('The host cannot enforce the selected workspace and profile policy');
  }
  await requireFullAccessConsent(mode, { scope: 'expose-workspace', workspaceId },
    host.confirmFullAccess?.bind(host));
  return execution;
}
