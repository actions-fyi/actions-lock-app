import { completeCheckRun, openCheckRun, type CheckRunId } from './check-run.ts';
import { checkLockfile, readConfig } from './check.ts';
import { ConfigError } from './config.ts';
import { commitLockfile } from './fix.ts';
import { RepositoryClient } from './github.ts';
import type { Job } from './job.ts';
import { findRechecks } from './recheck.ts';
import { failure, fixed, uncommitted, type CheckResult } from './report.ts';

type Credentials = Parameters<typeof RepositoryClient.connect>[1];

export interface JobOutcome {
  readonly outcome: string;
  readonly requests: number;
  /** The fix commit, or why there is none. */
  readonly fix?: string;
  /** How many other checks of the commit run again. */
  readonly rechecks?: number;
}

/** Puts a job into the queue. */
export type Enqueue = (job: Job) => Promise<unknown>;

/**
 * Ends the check. After a result that passes, the commit's other checks that
 * did not pass run again, so that theirs stays the newest result.
 *
 * @returns How many checks run again.
 */
async function finish(
  client: RepositoryClient,
  job: Job,
  checkRun: CheckRunId,
  result: CheckResult,
  enqueue: Enqueue,
): Promise<number> {
  await completeCheckRun(client, checkRun, result);
  if (result.conclusion === 'failure') {
    return 0;
  }
  const rechecks = await findRechecks(client, job, checkRun);
  if (!rechecks) {
    await completeCheckRun(
      client,
      checkRun,
      failure(
        'This commit has too many checks',
        'The app can’t tell whether all of them passed. Push a new commit to start again.',
      ),
    );
    return 0;
  }
  await Promise.all(rechecks.map(enqueue));
  return rechecks.length;
}

/** Runs a job. Running it again does no harm. */
export async function runJob(
  job: Job,
  credentials: Credentials,
  enqueue: Enqueue,
): Promise<JobOutcome> {
  const client = await RepositoryClient.connect(job, credentials);
  const config = await readConfig(client);
  if (!(config instanceof ConfigError) && config.mode === 'off') {
    return { outcome: 'off', requests: client.requests };
  }
  const checkRun = await openCheckRun(client, job);
  const { result, lockfile, obstacle } = await checkLockfile(client, job, config);
  if (lockfile === undefined || config instanceof ConfigError || config.mode !== 'fix') {
    const isExplained = obstacle !== undefined && !(config instanceof ConfigError);
    const shown = isExplained && config.mode === 'fix' ? uncommitted(result, obstacle) : result;
    const rechecks = await finish(client, job, checkRun, shown, enqueue);
    return { outcome: result.conclusion, rechecks, requests: client.requests };
  }
  const fix = await commitLockfile(client, job, lockfile);
  const isFixed = typeof fix !== 'string';
  const shown = isFixed ? fixed(fix) : uncommitted(result, fix);
  const rechecks = await finish(client, job, checkRun, shown, enqueue);
  return {
    outcome: isFixed ? 'fixed' : result.conclusion,
    fix: isFixed ? fix.sha : fix,
    rechecks,
    requests: client.requests,
  };
}

/** Ends the check of a job whose attempts all failed, so that it never hangs. */
export async function giveUp(job: Job, credentials: Credentials): Promise<JobOutcome> {
  const client = await RepositoryClient.connect(job, credentials);
  await completeCheckRun(
    client,
    await openCheckRun(client, job),
    failure(
      'The check could not finish',
      'GitHub did not answer every question, even after several attempts. Press Re-run to try again.',
    ),
  );
  return { outcome: 'gave-up', requests: client.requests };
}
