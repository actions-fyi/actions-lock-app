import {
  lock,
  LOCKFILE_PATH,
  LockfileError,
  WorkflowError,
  type LockResult,
} from '@actions-fyi/actions-lock';
import { CommitFiles, UnreadableFileError } from './commit-files.ts';
import { ConfigError, parseConfig, type Config } from './config.ts';
import type { RepositoryClient } from './github.ts';
import type { Job } from './job.ts';
import { affectsLockfile, CONFIG_PATH, isWorkflow, WORKFLOWS_DIRECTORY } from './paths.ts';
import { failure, neutral, reportOf, success, type CheckResult } from './report.ts';

/** GitHub left questions open that a later attempt may answer. */
export class UnansweredError extends Error {
  override readonly name = 'UnansweredError';
}

/** What a check found, with the fix when the lockfile alone needs one. */
export interface Checked {
  readonly result: CheckResult;
  readonly lockfile?: string;
}

const PAGE_SIZE = 100;
/** GitHub lists no more than 3,000 files of a pull request. */
const MAX_PAGES = 30;

/** Reads the config of the default branch, so that a pull request can't relax it. */
export async function readConfig(client: RepositoryClient): Promise<Config | ConfigError> {
  try {
    return parseConfig(await new CommitFiles(client, 'HEAD').read(CONFIG_PATH));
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
    paths.push(
      ...data.flatMap(({ filename, previous_filename: previous }) =>
        previous === undefined ? [filename] : [filename, previous],
      ),
    );
    if (data.length < PAGE_SIZE) {
      return paths;
    }
  }
  return undefined;
}

async function runLock(
  client: RepositoryClient,
  files: CommitFiles,
  config: Config,
): Promise<LockResult | CheckResult> {
  try {
    const result = await lock(files, client.library, config.lock);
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
 * The new lockfile, when nothing else has to change and there is one to correct.
 * A missing lockfile may have been deleted on purpose.
 */
async function lockfileFix(
  { valid, changes }: LockResult,
  files: CommitFiles,
): Promise<string | undefined> {
  return valid && changes.size === 1 && (await files.read(LOCKFILE_PATH)) !== undefined
    ? changes.get(LOCKFILE_PATH)
    : undefined;
}

/**
 * Checks the lockfile of the job's commit. It changes nothing.
 *
 * @throws {UnansweredError} when a later attempt may give an answer.
 */
export async function checkLockfile(
  client: RepositoryClient,
  { headSha, pullNumber }: Job,
  config: Config | ConfigError,
): Promise<Checked> {
  const changed = pullNumber === undefined ? undefined : await changedPaths(client, pullNumber);
  if (changed && !changed.some(affectsLockfile)) {
    return {
      result: success(
        'Nothing to check',
        'This pull request changes no workflow, action or lockfile.',
      ),
    };
  }
  if (config instanceof ConfigError) {
    return { result: failure('The config has a mistake', config.message) };
  }

  const files = new CommitFiles(client, headSha);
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
    if (!isInUse) {
      return {
        result: neutral(
          'There is no lockfile yet',
          'Run `gh actions-lock` and commit the lockfile it creates. From then on, this check keeps an eye on it.',
        ),
      };
    }
  }

  const result = await runLock(client, files, config);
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
  const lockfile = await lockfileFix(result, files);
  return {
    result: reportOf(result, new Map(texts)),
    ...(lockfile !== undefined && { lockfile }),
  };
}
