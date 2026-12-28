import { completeCheckRun, findOpenCheckRun, openCheckRun, type CheckRunId } from './check-run.ts';
import { checkLockfile, readConfig } from './check.ts';
import { ConfigError } from './config.ts';
import { commitLockfile } from './fix.ts';
import { RepositoryClient } from './github.ts';
import { heldSubject, subjectOf, type Job } from './job.ts';
import { isCurrent, readOtherChecks, type OtherChecks } from './other-checks.ts';
import { failure, fixed, held, superseded, uncommitted, type CheckResult } from './report.ts';
import { RETRY_DELAYS } from './settings.ts';

type Credentials = Parameters<typeof RepositoryClient.connect>[1];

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
 */
async function withClient(
  job: Job,
  credentials: Credentials,
  use: (client: RepositoryClient) => Promise<JobOutcome>,
): Promise<JobOutcome> {
  const client = await RepositoryClient.connect(job, credentials);
  try {
    return await use(client);
  } catch (error) {
    throw client.rateLimit ?? error;
  }
}

async function check(client: RepositoryClient, job: Job, enqueue: Enqueue): Promise<JobOutcome> {
  // While a job was put off, a newer commit may have made it pointless.
  const wasPutOff = job.postponed !== undefined || job.rateLimited !== undefined;
  if (wasPutOff && !(await isCurrent(client, job, job.headSha))) {
    const open = await findOpenCheckRun(client, job);
    if (open !== undefined) {
      await completeCheckRun(client, open, superseded());
    }
    return { outcome: 'superseded', requests: client.requests };
  }
  const config = await readConfig(client);
  if (!(config instanceof ConfigError) && config.mode === 'off') {
    return { outcome: 'off', requests: client.requests };
  }
  const checkRun = await openCheckRun(client, job);
  const { result, lockfile, obstacle } = await checkLockfile(client, job, config);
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
export async function runJob(
  job: Job,
  credentials: Credentials,
  enqueue: Enqueue,
): Promise<JobOutcome> {
  return await withClient(job, credentials, (client) => check(client, job, enqueue));
}

/** Ends the check of a job whose attempts all failed, so that it never hangs. */
export async function giveUp(job: Job, credentials: Credentials): Promise<JobOutcome> {
  return await withClient(job, credentials, async (client) => {
    await completeCheckRun(
      client,
      await openCheckRun(client, job),
      failure(
        'The check could not finish',
        'GitHub did not answer every question, even after several attempts. Press Re-run to try again.',
      ),
    );
    return { outcome: 'gave-up', requests: client.requests };
  });
}
