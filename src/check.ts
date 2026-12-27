import {
  lock,
  LOCKFILE_PATH,
  LockfileError,
  WorkflowError,
  type Finding,
  type LockResult,
} from '@actions-fyi/actions-lock';
import { compareWithBase, keepsPins, withLockfile } from './base.ts';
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

/** The files of the commit that the pull request branched off. */
async function baseFiles(
  client: RepositoryClient,
  { headSha, pullNumber }: Job & { readonly pullNumber: number },
): Promise<CommitFiles> {
  const { octokit, repository } = client;
  const { data: pull } = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
    ...repository,
    pull_number: pullNumber,
  });
  const { data } = await octokit.request('GET /repos/{owner}/{repo}/compare/{basehead}', {
    ...repository,
    basehead: `${pull.base.sha}...${headSha}`,
    per_page: 1,
  });
  return new CommitFiles(client, data.merge_base_commit.sha);
}

/** What the library found, limited to what a pull request is responsible for. */
interface Update extends LockResult {
  readonly known: readonly Finding[];
  /** Whether the app may commit the new lockfile. */
  readonly isCommittable: boolean;
}

async function lockAll(
  client: RepositoryClient,
  files: CommitFiles,
  config: Config,
): Promise<Update> {
  const result = await lock(files, client.library, config.lock);
  return { ...result, known: [], isCommittable: false };
}

/** Updates the lockfile only for what the pull request changes. */
async function lockChanges(
  client: RepositoryClient,
  files: CommitFiles,
  job: Job & { readonly pullNumber: number },
  changed: readonly string[] | undefined,
  config: Config,
): Promise<Update> {
  const { paths, start, known, notes, isOwnUpdate } = await compareWithBase(
    await baseFiles(client, job),
    files,
    changed,
    config.lock,
  );
  const { valid, findings, changes }: LockResult = paths.length
    ? await lock(withLockfile(files, start), client.library, { ...config.lock, paths })
    : { valid: true, findings: [], changes: new Map() };

  const before = await files.read(LOCKFILE_PATH);
  const after = changes.has(LOCKFILE_PATH) ? changes.get(LOCKFILE_PATH) : start;
  const others = [...changes].filter(([path]) => path !== LOCKFILE_PATH);
  const isNew = valid && after !== before;
  return {
    valid,
    findings: [...findings, ...notes],
    changes: new Map(isNew ? [...others, [LOCKFILE_PATH, after]] : others),
    known,
    isCommittable:
      isNew &&
      isOwnUpdate &&
      !others.length &&
      // A missing lockfile may have been deleted on purpose.
      before !== undefined &&
      after !== undefined &&
      keepsPins(start, after),
  };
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

  const result = await attempt(client, async () =>
    pullNumber === undefined
      ? await lockAll(client, files, config)
      : await lockChanges(client, files, { ...job, pullNumber }, changed, config),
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
  const lockfile = result.isCommittable ? result.changes.get(LOCKFILE_PATH) : undefined;
  return {
    result: reportOf(result, new Map(texts), result.known),
    ...(lockfile !== undefined && { lockfile }),
  };
}
