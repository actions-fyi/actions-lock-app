import { BOOLEANS, ConfigError, MODES, type Mode } from './config.ts';
import type { RepositoryClient } from './github.ts';
import type { Job } from './job.ts';

/** What an organization sets through custom properties. A property without a value is absent. */
export interface Properties {
  readonly required?: boolean;
  readonly mode?: Mode;
  readonly onboard?: boolean;
}

/**
 * Reads the custom properties of the job's repository, with the defaults that
 * the organization gives them.
 *
 * @param prefix What the names start with, such as `actions-lockfile`.
 * @returns A {@link ConfigError} for a value that a property can't have.
 */
export async function readProperties(
  { octokit, repository }: RepositoryClient,
  job: Job,
  prefix: string,
): Promise<Properties | ConfigError> {
  // Only organizations have custom properties.
  if (job.repository.isPersonal) {
    return {};
  }
  const { data } = await octokit.request('GET /repos/{owner}/{repo}/properties/values', repository);
  const values = new Map(data.map(({ property_name: name, value }) => [name, value]));
  const read = <const TValue>(key: string, allowed: readonly TValue[]): TValue | undefined => {
    const name = `${prefix}-${key}`;
    const value = values.get(name) ?? undefined;
    // GitHub gives every value as text, also true and false.
    const found = allowed.find((candidate) => String(candidate) === value);
    if (value !== undefined && found === undefined) {
      throw new ConfigError(`The custom property ${name} must be ${allowed.join(' or ')}`);
    }
    return found;
  };
  try {
    const required = read('required', BOOLEANS);
    const mode = read('mode', MODES);
    const onboard = read('onboard', BOOLEANS);
    return {
      ...(required !== undefined && { required }),
      ...(mode !== undefined && { mode }),
      ...(onboard !== undefined && { onboard }),
    };
  } catch (error) {
    if (error instanceof ConfigError) {
      return error;
    }
    throw error;
  }
}
