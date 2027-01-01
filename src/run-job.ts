import { FailedJobError, type Cause } from './cause.ts';
import { completeCheckRun, findOpenCheckRun, openCheckRun, type CheckRunId } from './check-run.ts';
import { checkCommit } from './check.ts';
import { ConfigError } from './config.ts';
import { commitLockfile } from './fix.ts';
import { RepositoryClient } from './github.ts';
import { heldSubject, subjectOf, type Job } from './job.ts';
import { isCurrent, readOtherChecks, type OtherChecks } from './other-checks.ts';
import { readConfig } from './read-config.ts';
import { cancelled, failure, fixed, held, uncommitted, type CheckResult } from './report.ts';
import { RETRY_DELAYS } from './settings.ts';

type Credentials = Parameters<typeof RepositoryClient.connect>[1];

/** What a job needs from the Worker's environment. */
type JobEnv = Credentials & Pick<Env, 'CONFIG_PATH'>;

export interface JobOutcome {
  readonly outcome: string;
  readonly requests: number;
  /** The fix commit, or why there is none. */
  readonly fix?: string;
  /** Why the check shows another check's result instead of its own. */
  readonly held?: string;
}

/** Puts a job into the queue, to start after a number of seconds. */
export type Enqueue = (job: Job, delaySeconds: number) => Promise<unknown>;

/**
 * Ends the check. A result that passes is only shown when no other check of
 * the commit failed or is still running; otherwise the run is held.
 *
 * @returns Why the run is held. Undefined when it shows its own result.
 */
async function finish(
  client: RepositoryClient,
  job: Job,
  checkRun: CheckRunId,
  result: CheckResult,
  enqueue: Enqueue,
): Promise<OtherChecks['kind'] | undefined> {
  if (result.conclusion === 'failure') {
    await completeCheckRun(client, checkRun, result);
    return undefined;
  }
  const hold = async (
    others: Exclude<OtherChecks, { kind: 'clear' }>,
  ): Promise<typeof others.kind> => {
    await completeCheckRun(client, checkRun, held(result, others), heldSubject(subjectOf(job)));
    // Two checks that wait for each other would both stay held. The one that
    // started last looks again, a limited number of times.
    const delay = RETRY_DELAYS[job.waits ?? 0];
    if (others.kind === 'unfinished' && others.startedFirst && delay !== undefined) {
      await enqueue({ ...job, waits: (job.waits ?? 0) + 1 }, delay);
    }
    return others.kind;
  };
  const before = await readOtherChecks(client, job, checkRun);
  if (before.kind !== 'clear') {
    return await hold(before);
  }
  await completeCheckRun(client, checkRun, result);
  // A check that failed in the meantime may have ended first. One that is
  // running now started later and ends later, so its result will be the newest.
  const after = await readOtherChecks(client, job, checkRun);
  return after.kind === 'failed' || after.kind === 'unknown' ? await hold(after) : undefined;
}

/**
 * Connects to GitHub for a job.
 *
 * @throws {RateLimitError} when GitHub reported a rate limit, whatever error it led to.
 * @throws {FailedJobError} when it failed for another reason.
 */
async function withClient<T>(
  job: Job,
  credentials: Credentials,
  use: (client: RepositoryClient) => Promise<T>,
): Promise<T> {
  const client = await RepositoryClient.connect(job, credentials);
  try {
    return await use(client);
  } catch (error) {
    if (client.rateLimit) {
      throw client.rateLimit;
    }
    const cause = await client.causeOf(error);
    // Asking for the cause can meet a rate limit too.
    throw client.rateLimit ?? new FailedJobError(cause, error);
  }
}

function isOff(config: Awaited<ReturnType<typeof readConfig>>): boolean {
  return !(config instanceof ConfigError) && config.mode === 'off';
}

/** Ends the run that a job opened before it was put off, if there is one. */
async function cancel(client: RepositoryClient, job: Job, reason: string): Promise<void> {
  const open = await findOpenCheckRun(client, job);
  if (open !== undefined) {
    await completeCheckRun(client, open, cancelled(reason));
  }
}

async function check(
  client: RepositoryClient,
  job: Job,
  configPath: string,
  enqueue: Enqueue,
): Promise<JobOutcome> {
  const wasPutOff = job.postponed !== undefined || job.rateLimited !== undefined;
  // In the meantime, a newer commit may have made the job pointless. Other jobs
  // don't ask, as GitHub may not know a new commit everywhere yet.
  if ((wasPutOff || job.isLate) && !(await isCurrent(client, job, job.headSha))) {
    await cancel(
      client,
      job,
      'The pull request was closed or has a newer commit, which gets its own check.',
    );
    return { outcome: 'superseded', requests: client.requests };
  }
  const config = await readConfig(client, job, configPath);
  if (isOff(config)) {
    if (wasPutOff) {
      await cancel(client, job, 'The app was turned off for this repository.');
    }
    return { outcome: 'off', requests: client.requests };
  }
  const checkRun = await openCheckRun(client, job);
  const { result, lockfile, obstacle } = await checkCommit(client, job, config, configPath);
  if (lockfile === undefined || config instanceof ConfigError || config.mode !== 'fix') {
    const isExplained = obstacle !== undefined && !(config instanceof ConfigError);
    const shown = isExplained && config.mode === 'fix' ? uncommitted(result, obstacle) : result;
    const reason = await finish(client, job, checkRun, shown, enqueue);
    return {
      outcome: result.conclusion,
      ...(reason && { held: reason }),
      requests: client.requests,
    };
  }
  const fix = await commitLockfile(client, job, lockfile);
  const isFixed = typeof fix !== 'string';
  const shown = isFixed ? fixed(fix) : uncommitted(result, fix);
  const reason = await finish(client, job, checkRun, shown, enqueue);
  return {
    outcome: isFixed ? 'fixed' : result.conclusion,
    fix: isFixed ? fix.sha : fix,
    ...(reason && { held: reason }),
    requests: client.requests,
  };
}

/**
 * Runs a job. Running it again does no harm.
 *
 * @throws {RateLimitError} when the job has to run again after a pause.
 */
export async function runJob(job: Job, env: JobEnv, enqueue: Enqueue): Promise<JobOutcome> {
  return await withClient(job, env, (client) => check(client, job, env.CONFIG_PATH, enqueue));
}

/**
 * Shows the check of a job that is about to be put off as waiting. Without it,
 * the commit could show that another check passed until the job runs.
 *
 * @returns Whether the job is needed at all.
 * @throws {RateLimitError} when GitHub takes no requests at the moment.
 */
export async function announce(job: Job, env: JobEnv): Promise<boolean> {
  return await withClient(job, env, async (client) => {
    if (isOff(await readConfig(client, job, env.CONFIG_PATH))) {
      return false;
    }
    await openCheckRun(client, job, 'queued');
    return true;
  });
}

/** What the check says when all attempts failed. */
const REASONS: Readonly<Record<Cause, string>> = {
  app: 'The app had an error, even after several attempts. Press Re-run to try again.',
  github:
    'GitHub did not answer every question, even after several attempts. Press Re-run to try again.',
  customer:
    'GitHub did not let the app use this repository, for example because the app was suspended. Press Re-run to try again.',
  limit: 'GitHub’s rate limit stopped the app again and again. Press Re-run to try again later.',
};

/** Ends the check of a job whose attempts all failed, so that it never hangs. */
export async function giveUp(
  job: Job,
  credentials: Credentials,
  cause: Cause,
): Promise<JobOutcome> {
  return await withClient(job, credentials, async (client) => {
    await completeCheckRun(
      client,
      await openCheckRun(client, job),
      failure('The check could not finish', REASONS[cause]),
    );
    return { outcome: 'gave-up', requests: client.requests };
  });
}
