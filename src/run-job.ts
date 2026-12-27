import { completeCheckRun, openCheckRun } from './check-run.ts';
import { checkLockfile, readConfig } from './check.ts';
import { ConfigError } from './config.ts';
import { commitLockfile } from './fix.ts';
import { RepositoryClient } from './github.ts';
import type { Job } from './job.ts';
import { failure, fixed, uncommitted } from './report.ts';

type Credentials = Parameters<typeof RepositoryClient.connect>[1];

export interface JobOutcome {
  readonly outcome: string;
  readonly requests: number;
  /** The fix commit, or why there is none. */
  readonly fix?: string;
}

/** Runs a job. Running it again does no harm. */
export async function runJob(job: Job, credentials: Credentials): Promise<JobOutcome> {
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
    await completeCheckRun(client, checkRun, shown);
    return { outcome: result.conclusion, requests: client.requests };
  }
  const fix = await commitLockfile(client, job, lockfile);
  const isFixed = typeof fix !== 'string';
  await completeCheckRun(client, checkRun, isFixed ? fixed(fix) : uncommitted(result, fix));
  return {
    outcome: isFixed ? 'fixed' : result.conclusion,
    fix: isFixed ? fix.sha : fix,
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
