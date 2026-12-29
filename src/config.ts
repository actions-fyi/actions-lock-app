import type { LockOptions } from '@actions-fyi/actions-lock';
import { parse, YAMLError } from 'yaml';

export type Mode = 'fix' | 'report' | 'off';

export interface Config {
  readonly mode: Mode;
  /** Whether the check fails when the repository has workflows but no lockfile. */
  readonly required: boolean;
  readonly lock: LockOptions;
}

/** The config file has a mistake. The message says which. */
export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

const BOOLEANS = [true, false] as const;

function isMapping(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseYaml(text: string, path: string): unknown {
  try {
    return parse(text);
  } catch (error) {
    if (error instanceof YAMLError) {
      throw new ConfigError(`${path} is not valid YAML: ${error.message}`, { cause: error });
    }
    throw error;
  }
}

/**
 * Reads the config file. Without one, every setting has its default.
 *
 * @param path Where the file is, for the messages.
 * @throws {ConfigError} for an unknown key or value, so that a typo never
 * silently changes what the app does.
 */
export function parseConfig(text: string | undefined, path: string): Config {
  const content = (text === undefined ? undefined : parseYaml(text, path)) ?? {};
  if (!isMapping(content)) {
    throw new ConfigError(`${path} must be a mapping of keys to values`);
  }
  const unread = new Set(Object.keys(content));
  const setting = <const TValue>(
    key: string,
    values: readonly TValue[],
    defaultValue: NoInfer<TValue>,
  ): TValue => {
    if (!unread.delete(key)) {
      return defaultValue;
    }
    const found = values.find((value) => value === content[key]);
    if (found === undefined) {
      throw new ConfigError(`${path}: ${key} must be ${values.join(' or ')}`);
    }
    return found;
  };

  const config: Config = {
    mode: setting('mode', ['fix', 'report', 'off'], 'fix'),
    required: setting('required', BOOLEANS, false),
    lock: {
      onboard: setting('onboard', BOOLEANS, true),
      narrow: setting('narrow', BOOLEANS, true),
      migrateLocalActions: setting('migrate-local-actions', BOOLEANS, false),
      ignoreLocalActions: setting('local-actions', ['error', 'warn'], 'error') === 'warn',
    },
  };
  const [unknown] = unread;
  if (unknown !== undefined) {
    throw new ConfigError(`${path}: there is no setting named ${unknown}`);
  }
  return config;
}
