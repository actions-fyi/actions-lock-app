import type { LockOptions } from '@actions-fyi/actions-lock';
import { parse, YAMLError } from 'yaml';

export type Mode = 'fix' | 'report' | 'off';

/** What a config file says. A setting it doesn't name is absent. */
export interface Settings {
  readonly mode?: Mode;
  readonly required?: boolean;
  readonly onboard?: boolean;
  readonly narrow?: boolean;
  readonly migrateLocalActions?: boolean;
  readonly localActions?: 'error' | 'warn';
}

export interface Config {
  readonly mode: Mode;
  /** Whether the check fails when the repository has workflows but no lockfile. */
  readonly required: boolean;
  readonly lock: LockOptions;
}

/** A config file has a mistake. The message says which. */
export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

type Mapping = Readonly<Record<string, unknown>>;

/** More than 100 rules take. Parsing a longer file would cost every check too much time. */
const MAX_LENGTH = 50_000;
const BOOLEANS = [true, false] as const;

export function isMapping(value: unknown): value is Mapping {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reads the mapping that a config file consists of. It's empty without a file.
 *
 * @param path Where the file is, for the messages.
 */
export function parseMapping(text: string | undefined, path: string): Mapping {
  if (text !== undefined && text.length > MAX_LENGTH) {
    throw new ConfigError(`${path} must not be longer than ${MAX_LENGTH} characters`);
  }
  let content: unknown;
  try {
    content = (text === undefined ? undefined : parse(text)) ?? {};
  } catch (error) {
    if (error instanceof YAMLError) {
      throw new ConfigError(`${path} is not valid YAML: ${error.message}`, { cause: error });
    }
    throw error;
  }
  if (!isMapping(content)) {
    throw new ConfigError(`${path} must be a mapping of keys to values`);
  }
  return content;
}

/** Refuses keys that nothing reads, so that a typo never silently changes what the app does. */
export function assertKeys(content: Mapping, known: readonly string[], place: string): void {
  const unknown = Object.keys(content).find((key) => !known.includes(key));
  if (unknown !== undefined) {
    throw new ConfigError(`${place}: there is no setting named ${unknown}`);
  }
}

/**
 * Reads the settings in a mapping.
 *
 * @param place Where they are, for the messages.
 * @throws {ConfigError} for an unknown key or value.
 */
export function readSettings(content: Mapping, place: string): Settings {
  const known: string[] = [];
  const setting = <const TName extends string, const TValue>(
    name: TName,
    key: string,
    values: readonly TValue[],
  ): { readonly [TKey in TName]?: TValue } => {
    known.push(key);
    if (!Object.hasOwn(content, key)) {
      return {};
    }
    const found = values.find((value) => value === content[key]);
    if (found === undefined) {
      throw new ConfigError(`${place}: ${key} must be ${values.join(' or ')}`);
    }
    return { [name]: found } as { readonly [TKey in TName]?: TValue };
  };

  const settings: Settings = {
    ...setting('mode', 'mode', ['fix', 'report', 'off']),
    ...setting('required', 'required', BOOLEANS),
    ...setting('onboard', 'onboard', BOOLEANS),
    ...setting('narrow', 'narrow', BOOLEANS),
    ...setting('migrateLocalActions', 'migrate-local-actions', BOOLEANS),
    ...setting('localActions', 'local-actions', ['error', 'warn']),
  };
  assertKeys(content, known, place);
  return settings;
}

/** Gives every setting that is absent its default. */
export function toConfig(settings: Settings): Config {
  return {
    mode: settings.mode ?? 'fix',
    required: settings.required ?? false,
    lock: {
      onboard: settings.onboard ?? true,
      narrow: settings.narrow ?? true,
      migrateLocalActions: settings.migrateLocalActions ?? false,
      ignoreLocalActions: settings.localActions === 'warn',
    },
  };
}

/**
 * Reads the config file of a repository.
 *
 * @throws {ConfigError} for a mistake.
 */
export function parseConfig(text: string | undefined, path: string): Settings {
  return readSettings(parseMapping(text, path), path);
}

/**
 * Puts what the organization sets over what the repository sets. When the
 * organization requires a lockfile, neither can turn the check off or allow gaps.
 */
export function combine(repository: Settings, organization: Settings): Config {
  const settings = { ...repository, ...organization };
  return toConfig(
    organization.required
      ? { ...settings, onboard: true, ...(settings.mode === 'off' && { mode: 'report' }) }
      : settings,
  );
}
