import { isAbsolute } from 'node:path';
import { SELECTION_ID } from './config-schema.js';
import { isNonEmptyString, isRecord } from './json.js';
import {
  READ_ONLY_PRESET, validateProfile, WorkspacePolicyError,
  type AgentPermissionPreset, type ProfileCeiling, type RemoteDevice, type WorkspaceExposure, type WorkspaceMode,
} from './workspace-policy.js';

export class ConfigError extends Error {
  readonly code = 'config_invalid';

  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) throw new ConfigError(field + ' must be an object');
  return value;
}

function id(value: unknown, field: string): string {
  if (typeof value !== 'string' || !SELECTION_ID.test(value)) {
    throw new ConfigError(field + ' must be a printable identifier');
  }
  return value;
}

function requiredString(value: unknown, field: string): string {
  if (!isNonEmptyString(value)) throw new ConfigError(field + ' must be a non-empty string');
  return value;
}

function label(value: unknown, field: string): { label?: string } {
  return value === undefined ? {} : { label: requiredString(value, field) };
}

function boolean(value: unknown, field: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw new ConfigError(field + ' must be a boolean');
  return value;
}

function parseCeiling(value: unknown, field: string): ProfileCeiling {
  const record = value === undefined ? {} : object(value, field);
  if (Object.keys(record).some((key) => !['software', 'workspaceWrite', 'network'].includes(key))) {
    throw new ConfigError(field + ' contains unknown policy fields');
  }
  return {
    software: record.software === undefined ? 'dsh' : requiredString(record.software, field + '.software'),
    workspaceWrite: boolean(record.workspaceWrite, field + '.workspaceWrite'),
    network: boolean(record.network, field + '.network'),
  };
}

function parseMode(value: unknown, field: string): WorkspaceMode {
  if (value === undefined || value === 'whitelist') return 'whitelist';
  if (value === 'unrestricted') return 'unrestricted';
  throw new ConfigError(field + " must be 'whitelist' or 'unrestricted'");
}

function parseList<T extends { id: string }>(
  value: unknown, field: string, parse: (item: Record<string, unknown>, itemField: string) => T,
): readonly T[] {
  if (!Array.isArray(value)) throw new ConfigError(field + ' must be an array');
  const list = value.map((item, index) => {
    const itemField = field + '[' + index + ']';
    return parse(object(item, itemField), itemField);
  });
  if (new Set(list.map((entry) => entry.id)).size !== list.length) {
    throw new ConfigError(field + ' contains duplicate IDs');
  }
  return list;
}

export function parseDevice(value: unknown): RemoteDevice | undefined {
  if (value === undefined) return undefined;
  const device = object(value, 'config.device');
  return {
    id: id(device.id, 'config.device.id'),
    ...label(device.label, 'config.device.label'),
    workspaces: parseList(device.workspaces, 'config.device.workspaces', (entry, field) => ({
      id: id(entry.id, field + '.id'),
      ...label(entry.label, field + '.label'),
      mode: parseMode(entry.mode, field + '.mode'),
      ceiling: parseCeiling(entry.ceiling, field + '.ceiling'),
    })),
  };
}

export function parseExposure(value: unknown): WorkspaceExposure {
  const exposure = value === undefined ? {} : object(value, 'config.workspaceExposure');
  return {
    mode: parseMode(exposure.mode, 'config.workspaceExposure.mode'),
    ceiling: parseCeiling(exposure.ceiling, 'config.workspaceExposure.ceiling'),
    directories: parseList(exposure.directories === undefined ? [] : exposure.directories,
      'config.workspaceExposure.directories', (entry, field) => {
        const directory = requiredString(entry.directory, field + '.directory');
        if (!isAbsolute(directory)) throw new ConfigError(field + '.directory must be an absolute path');
        return { id: id(entry.id, field + '.id'), directory };
      }),
  };
}

export function parsePresets(value: unknown): readonly AgentPermissionPreset[] {
  if (value === undefined) return [READ_ONLY_PRESET];
  return parseList(value, 'config.permissionPresets', (entry, field) => {
    try {
      return {
        id: id(entry.id, field + '.id'),
        ...label(entry.label, field + '.label'),
        profile: validateProfile(entry.profile),
      };
    } catch (error) {
      if (error instanceof WorkspacePolicyError) throw new ConfigError(field + '.profile: ' + error.message);
      throw error;
    }
  });
}
