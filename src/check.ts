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
  /** Why the app must leave the fix to people, as the end of a sentence. */
  readonly obstacle?: string;
}

const PAGE_SIZE = 100;
/** GitHub lists no more than 3,000 files of a pull request. */
const MAX_PAGES = 30;
/** GitHub lists no more files than this in a comparison. */
const MAX_COMPARED_FILES = 300;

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
  readonly known: readonly Finding[];
  /** Why the app must not commit the changes, if there are any. */
  readonly obstacle?: string;
}

async function lockAll(
  client: RepositoryClient,
  files: CommitFiles,
  config: Config,
): Promise<Update> {
  const result = await lock(files, client.library, config.lock);
  return { ...result, known: [] };
}

interface Correction {
  readonly isOwnUpdate: boolean;
  /** How many files have to change besides the lockfile. */
  readonly others: number;
  readonly start: string | undefined;
  readonly before: string | undefined;
  readonly after: string | undefined;
}

/** Why the app must not commit a new lockfile. Undefined when it may. */
function findObstacle(correction: Correction): string | undefined {
  const { isOwnUpdate, others, start, before, after } = correction;
  if (others) {
    return 'a workflow or action has to change too, and the app only writes the lockfile';
  }
  if (before === undefined) {
    return 'the lockfile is missing, which may be on purpose';
  }
  if (after === undefined) {
    return 'the lockfile has to be deleted';
  }
  if (!isOwnUpdate) {
    return 'a workflow already had a problem before this pull request';
  }
  return keepsPins(start, after) ? undefined : 'it would change an existing pin';
}

/** Updates the lockfile only for what a change needs. */
async function lockChanges(
  client: RepositoryClient,
  files: CommitFiles,
  change: Change,
  config: Config,
): Promise<Update> {
  const { paths, start, known, notes, isOwnUpdate } = await compareWithBase(
    await change.loadBase(),
    files,
    change.paths,
    config.lock,
  );
  const { valid, findings, changes }: LockResult = paths.length
    ? await lock(withLockfile(files, start), client.library, { ...config.lock, paths })
    : { valid: true, findings: [], changes: new Map() };

  const before = await files.read(LOCKFILE_PATH);
  const after = changes.has(LOCKFILE_PATH) ? changes.get(LOCKFILE_PATH) : start;
  const others = [...changes].filter(([path]) => path !== LOCKFILE_PATH);
  const isNew = valid && after !== before;
  const obstacle = findObstacle({ isOwnUpdate, others: others.length, start, before, after });
  return {
    valid,
    findings: [...findings, ...notes],
    changes: new Map(isNew ? [...others, [LOCKFILE_PATH, after]] : others),
    known,
    ...(obstacle !== undefined && { obstacle }),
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
    change
      ? await lockChanges(client, files, change, config)
      : await lockAll(client, files, config),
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
  const { changes, obstacle, known } = result;
  const report = reportOf(result, new Map(texts), known);
  if (!changes.size || pullNumber === undefined) {
    return { result: report };
  }
  const lockfile = changes.get(LOCKFILE_PATH);
  return obstacle === undefined && lockfile !== undefined
    ? { result: report, lockfile }
    : { result: report, ...(obstacle !== undefined && { obstacle }) };
}
