import { CommitFiles, UnreadableFileError } from './commit-files.ts';
import { combine, ConfigError, parseConfig, type Config, type Settings } from './config.ts';
import {
  asksForDetails,
  findProperty,
  propertyNamesIn,
  type Details,
  type Properties,
} from './filter.ts';
import type { RepositoryAccess, RepositoryClient } from './github.ts';
import type { Job } from './job.ts';
import {
  ORG_REPOSITORY,
  orgPathOf,
  parseOrgConfig,
  settingsFor,
  type OrgConfig,
} from './org-config.ts';

type Parse<T> = (text: string | undefined, path: string) => T;

async function readFile<T>(
  files: CommitFiles,
  path: string,
  parse: Parse<T>,
): Promise<T | ConfigError> {
  try {
    return parse(await files.read(path), path);
  } catch (error) {
    if (error instanceof ConfigError) {
      return error;
    }
    if (error instanceof UnreadableFileError) {
      return new ConfigError(error.message, { cause: error });
    }
    throw error;
  }
}

/** The custom properties of the job's repository, with the defaults of its organization. */
async function readProperties(
  { octokit, repository }: RepositoryAccess,
  job: Job,
): Promise<Properties> {
  // Only organizations have custom properties.
  if (job.repository.isPersonal) {
    return new Map();
  }
  const { data } = await octokit.request('GET /repos/{owner}/{repo}/properties/values', repository);
  return new Map(data.map(({ property_name: name, value }) => [name, value]));
}

async function readDetails({ octokit, repository }: RepositoryAccess): Promise<Details> {
  const { data } = await octokit.request('GET /repos/{owner}/{repo}', repository);
  const { visibility = data.private ? 'private' : 'public', fork, language } = data;
  return { visibility, fork, language };
}

/** Reads the organization's rules, whose filters have to be about its own repositories. */
async function readRules(
  files: CommitFiles,
  configPath: string,
  { repository: { owner } }: Job,
): Promise<OrgConfig | ConfigError> {
  return await readFile(files, orgPathOf(configPath), (text, path) =>
    parseOrgConfig(text, path, owner),
  );
}

function isOrgRepository({ repository }: Job): boolean {
  return repository.name.toLowerCase() === ORG_REPOSITORY;
}

/** What the organization sets for the job's repository. */
async function readOrgSettings(
  client: RepositoryClient,
  job: Job,
  configPath: string,
): Promise<Settings | ConfigError> {
  const access = isOrgRepository(job) ? client : await client.connectReader(ORG_REPOSITORY);
  if (access === undefined) {
    return {};
  }
  const files = new CommitFiles(access, 'HEAD');
  const rules = await readRules(files, configPath, job);
  if (rules instanceof ConfigError) {
    // Its repository may be private, while the check is public. So the mistake
    // itself is only named in a pull request there.
    return new ConfigError(
      `The organization’s config in ${job.repository.owner}/${ORG_REPOSITORY} can’t be used until its mistake is corrected.`,
      { cause: rules },
    );
  }
  const filters = rules.map(({ filter }) => filter);
  const [details, properties] = await Promise.all([
    filters.some(asksForDetails) ? readDetails(client) : undefined,
    filters.flatMap(propertyNamesIn).length ? readProperties(client, job) : undefined,
  ]);
  return settingsFor(rules, {
    name: `${job.repository.owner}/${job.repository.name}`,
    ...(details && { details }),
    ...(properties && { properties }),
  });
}

/**
 * Reads the settings that apply to a job, from the organization's file and the
 * repository's own. Both come from the default branch, so that a pull request
 * can't relax them.
 */
export async function readConfig(
  client: RepositoryClient,
  job: Job,
  configPath: string,
): Promise<Config | ConfigError> {
  const [organization, repository] = await Promise.all([
    readOrgSettings(client, job, configPath),
    readFile(new CommitFiles(client, 'HEAD'), configPath, parseConfig),
  ]);
  if (organization instanceof ConfigError) {
    return organization;
  }
  if (repository instanceof ConfigError) {
    // Where the organization turned the app off, a mistake in the file doesn't matter.
    const config = combine({}, organization);
    return config.mode === 'off' ? config : repository;
  }
  return combine(repository, organization);
}

/** What is noteworthy about the config files that a change contains. */
export interface ConfigReview {
  readonly mistake?: ConfigError;
  /** Properties in filters that may not exist. */
  readonly doubtful: readonly string[];
}

/**
 * Checks the config files that a change contains, without applying them.
 *
 * @param changed The changed files. Undefined when there are too many to tell.
 * @returns Undefined when there is none.
 */
export async function reviewConfigs(
  client: RepositoryClient,
  job: Job,
  configPath: string,
  changed: readonly string[] | undefined,
): Promise<ConfigReview | undefined> {
  const orgPath = orgPathOf(configPath);
  const isChanged = (path: string): boolean => changed?.includes(path) ?? true;
  const files = new CommitFiles(client, job.headSha);
  const own = isChanged(configPath) ? await readFile(files, configPath, parseConfig) : undefined;
  const rules =
    isOrgRepository(job) && isChanged(orgPath)
      ? await readRules(files, configPath, job)
      : undefined;
  const mistake = [own, rules].find((read) => read instanceof ConfigError);
  if (mistake) {
    return { mistake, doubtful: [] };
  }
  if (!own && !rules) {
    return undefined;
  }
  const names =
    rules && !(rules instanceof ConfigError)
      ? rules.flatMap(({ filter }) => propertyNamesIn(filter))
      : [];
  if (!names.length) {
    return { doubtful: [] };
  }
  // The list of the organization's properties would need a further permission.
  const properties = await readProperties(client, job);
  return {
    doubtful: [...new Set(names)].filter((name) => findProperty(properties, name) === undefined),
  };
}
