import {
  lock,
  lockChanges,
  LOCKFILE_PATH,
  LockfileError,
  WorkflowError,
  type Finding,
  type LockResult,
} from '@actions-fyi/actions-lock';
import { CommitFiles, UnreadableFileError } from './commit-files.ts';
import { ConfigError, parseConfig, type Config } from './config.ts';
import type { RepositoryClient } from './github.ts';
import type { Job } from './job.ts';
import { affectsLockfile, isWorkflow, WORKFLOWS_DIRECTORY } from './paths.ts';
import { readProperties, type Properties } from './properties.ts';
import { failure, missing, neutral, reportOf, success, type CheckResult } from './report.ts';

/** GitHub left questions open that a later attempt may answer. */
export class UnansweredError extends Error {
  override readonly name = 'UnansweredError';
}

/** What a check found, with the fix when the lockfile alone needs one. */
export interface Checked {
  readonly result: CheckResult;
  readonly lockfile?: string;
  /** Why the app must leave the fix to people, as the end of a sentence. */
  readonly obstacle?: string;
}

/** Where a deployment looks for its settings. */
export type ConfigSources = Pick<Env, 'CONFIG_PATH' | 'PROPERTY_PREFIX'>;

const PAGE_SIZE = 100;
/** GitHub lists no more than 3,000 files of a pull request. */
const MAX_PAGES = 30;
/** GitHub lists no more files than this in a comparison. */
const MAX_COMPARED_FILES = 300;

/** Reads the config file of the default branch, so that a pull request can't relax it. */
async function readConfigFile(
  client: RepositoryClient,
  path: string,
): Promise<Config | ConfigError> {
  try {
    return parseConfig(await new CommitFiles(client, 'HEAD').read(path), path);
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

/**
 * Puts the organization's properties over the config file. A required lockfile
 * comes first: neither of them can turn the check off or allow gaps then.
 */
function combine(file: Config, { required, mode, onboard }: Properties): Config {
  const isRequired = file.required || required === true;
  const chosenMode = mode ?? file.mode;
  return {
    mode: isRequired && chosenMode === 'off' ? 'report' : chosenMode,
    required: isRequired,
    lock: { ...file.lock, onboard: isRequired || (onboard ?? file.lock.onboard ?? true) },
  };
}

/** Reads the settings that apply to a job, from the custom properties and the config file. */
export async function readConfig(
  client: RepositoryClient,
  job: Job,
  { CONFIG_PATH, PROPERTY_PREFIX }: ConfigSources,
): Promise<Config | ConfigError> {
  const [properties, file] = await Promise.all([
    readProperties(client, job, PROPERTY_PREFIX),
    readConfigFile(client, CONFIG_PATH),
  ]);
  if (properties instanceof ConfigError) {
    return properties;
  }
  if (file instanceof ConfigError) {
    // The organization turned the app off, so a mistake in the file doesn't matter.
    return properties.mode === 'off' && !properties.required
      ? combine(parseConfig(undefined, CONFIG_PATH), properties)
      : file;
  }
  return combine(file, properties);
}

/** A renamed file counts under both of its names. */
function pathsOf(file: {
  readonly filename: string;
  readonly previous_filename?: string;
}): readonly string[] {
  const { filename, previous_filename: previous } = file;
  return previous === undefined ? [filename] : [filename, previous];
}

/** The files a pull request changes. Undefined when there are too many to tell. */
async function changedPaths(
  { octokit, repository }: RepositoryClient,
  pullNumber: number,
): Promise<readonly string[] | undefined> {
  const paths: string[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { data } = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}/files', {
      ...repository,
      pull_number: pullNumber,
      per_page: PAGE_SIZE,
      page,
    });
    paths.push(...data.flatMap(pathsOf));
    if (data.length < PAGE_SIZE) {
      return paths;
    }
  }
  return undefined;
}

/** What a job is about to add to a branch. */
interface Change {
  /** The changed files. Undefined when there are too many to tell. */
  readonly paths: readonly string[] | undefined;
  /** Finds the files of the commit that the change started from. */
  readonly loadBase: () => Promise<CommitFiles>;
}

async function compare(
  { octokit, repository }: RepositoryClient,
  base: string,
  { headSha }: Job,
): Promise<{ readonly mergeBase: string; readonly paths: readonly string[] | undefined }> {
  const { data } = await octokit.request('GET /repos/{owner}/{repo}/compare/{basehead}', {
    ...repository,
    basehead: `${base}...${headSha}`,
    per_page: 1,
  });
  const { files = [], merge_base_commit: mergeBase } = data;
  return {
    mergeBase: mergeBase.sha,
    paths: files.length < MAX_COMPARED_FILES ? files.flatMap(pathsOf) : undefined,
  };
}

/** The change a job checks. Undefined for a commit that is on its branch already. */
async function changeOf(client: RepositoryClient, job: Job): Promise<Change | undefined> {
  const { pullNumber, queuedFor } = job;
  if (queuedFor !== undefined) {
    const { mergeBase, paths } = await compare(client, queuedFor, job);
    return { paths, loadBase: async () => new CommitFiles(client, mergeBase) };
  }
  if (pullNumber === undefined) {
    return undefined;
  }
  return {
    paths: await changedPaths(client, pullNumber),
    loadBase: async () => {
      const { data: pull } = await client.octokit.request(
        'GET /repos/{owner}/{repo}/pulls/{pull_number}',
        { ...client.repository, pull_number: pullNumber },
      );
      return new CommitFiles(client, (await compare(client, pull.base.sha, job)).mergeBase);
    },
  };
}

/** What the library found, limited to what a pull request is responsible for. */
interface Update extends LockResult {
  /** Errors that the change didn't cause. Undefined when everything was checked. */
  readonly older?: readonly Finding[];
  /** Why the app must not commit the changes, if there are any. */
  readonly obstacle?: string;
}

/** Why the app must not commit the changes. Undefined when it may. */
function findObstacle(
  changes: LockResult['changes'],
  before: string | undefined,
): string | undefined {
  if ([...changes.keys()].some((path) => path !== LOCKFILE_PATH)) {
    return 'a workflow or action has to change too, and the app only writes the lockfile';
  }
  if (before === undefined) {
    return 'the lockfile is missing, which may be on purpose';
  }
  return changes.has(LOCKFILE_PATH) && changes.get(LOCKFILE_PATH) === undefined
    ? 'the lockfile has to be deleted'
    : undefined;
}

/** Updates the lockfile only for what a change needs. */
async function lockChange(
  client: RepositoryClient,
  files: CommitFiles,
  change: Change,
  config: Config,
): Promise<Update> {
  const base = await change.loadBase();
  const result = await lockChanges(base, files, client.library, config.lock);
  const obstacle = findObstacle(result.changes, await files.read(LOCKFILE_PATH));
  return { ...result, ...(obstacle !== undefined && { obstacle }) };
}

/** Runs the library, and turns what it can't work with into a result. */
async function attempt(
  client: RepositoryClient,
  run: () => Promise<Update>,
): Promise<Update | CheckResult> {
  try {
    const result = await run();
    return client.isOverLimit ? tooManyRequests() : result;
  } catch (error) {
    if (client.isOverLimit) {
      return tooManyRequests();
    }
    if (
      error instanceof LockfileError ||
      error instanceof WorkflowError ||
      error instanceof UnreadableFileError
    ) {
      return failure('The lockfile can’t be checked', error.message);
    }
    throw error;
  }
}

function tooManyRequests(): CheckResult {
  return failure(
    'The workflows use too many actions',
    'Checking them takes more requests to GitHub than one check may send.',
  );
}

/**
 * Checks the lockfile of the job's commit. It changes nothing.
 *
 * @throws {UnansweredError} when a later attempt may give an answer.
 */
export async function checkLockfile(
  client: RepositoryClient,
  job: Job,
  config: Config | ConfigError,
): Promise<Checked> {
  const { headSha, pullNumber } = job;
  const change = await changeOf(client, job);
  const changed = change?.paths;
  if (changed && !changed.some(affectsLockfile)) {
    return {
      result: success('Nothing to check', 'No workflow, action or lockfile changes here.'),
    };
  }
  if (config instanceof ConfigError) {
    return { result: failure('The config has a mistake', config.message) };
  }

  const files = new CommitFiles(client, headSha);
  let isFirst = false;
  const paths = (await files.list(WORKFLOWS_DIRECTORY)).map(
    (name) => `${WORKFLOWS_DIRECTORY}/${name}`,
  );
  if (!paths.includes(LOCKFILE_PATH)) {
    if (!paths.some(isWorkflow)) {
      return { result: success('Nothing to check', 'This repository has no workflows.') };
    }
    // A pull request that deletes the lockfile must not pass as one without it.
    const isInUse =
      changed?.includes(LOCKFILE_PATH) ||
      (await new CommitFiles(client, 'HEAD').read(LOCKFILE_PATH)) !== undefined;
    isFirst = !isInUse && config.required;
    if (!isInUse && !isFirst) {
      return {
        result: neutral(
          'There is no lockfile yet',
          'Run `gh actions-lock` and commit the lockfile it creates. From then on, this check keeps an eye on it.',
        ),
      };
    }
    // Neither side of the comparison has a lockfile, so nothing would be checked.
    if (!isFirst && changed && !changed.includes(LOCKFILE_PATH)) {
      return {
        result: failure(
          'This branch has no lockfile yet',
          'The default branch has one by now. Merge it into this branch, so that the lockfile can follow the changes here.',
        ),
      };
    }
  }

  const result = await attempt(client, async () =>
    change && !isFirst
      ? await lockChange(client, files, change, config)
      : await lock(files, client.library, config.lock),
  );
  if ('conclusion' in result) {
    return { result };
  }
  // An open question also leaves other errors behind that an answer would settle.
  const open = result.findings.filter(({ retryable }) => retryable);
  if (open.length) {
    throw new UnansweredError(`GitHub left ${open.length} questions open`);
  }
  const shown = new Set([
    ...result.changes.keys(),
    ...result.findings.flatMap(({ workflow }) => workflow ?? []),
  ]);
  const texts = await Promise.all(
    [...shown].map(async (path) => [path, await files.read(path)] as const),
  );
  // The branch of a merge queue takes no commits.
  const { changes, obstacle, older } = result;
  const report = reportOf(result, new Map(texts), older);
  if (isFirst) {
    return {
      result: missing(report),
      ...(pullNumber !== undefined && {
        obstacle: 'the first lockfile locks every action, not only what this pull request changes',
      }),
    };
  }
  if (!changes.size || pullNumber === undefined) {
    return { result: report };
  }
  const lockfile = changes.get(LOCKFILE_PATH);
  return obstacle === undefined && lockfile !== undefined
    ? { result: report, lockfile }
    : { result: report, ...(obstacle !== undefined && { obstacle }) };
}
