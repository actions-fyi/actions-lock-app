import type { RepositoryClient } from './github.ts';
import { subjectOf, type Job } from './job.ts';
import { waiting, type CheckResult } from './report.ts';
import { CHECK_NAME } from './settings.ts';

export type CheckRunId = number | bigint;

/** The parts of a check run that the app reads back. */
export interface CheckRun {
  readonly id: CheckRunId;
  readonly status: string;
  readonly conclusion: string | null;
  readonly external_id: string | null;
}

const PAGE_SIZE = 100;
/** Far more runs than the checks of one commit leave behind. */
const MAX_PAGES = 10;

/**
 * The app's own check runs of a commit, the older ones too: GitHub lists only
 * the newest unless it is asked for all. Undefined when there are too many to
 * read.
 */
export async function listCheckRuns(
  { octokit, repository, appId }: RepositoryClient,
  headSha: string,
): Promise<readonly CheckRun[] | undefined> {
  const runs: CheckRun[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { data } = await octokit.request('GET /repos/{owner}/{repo}/commits/{ref}/check-runs', {
      ...repository,
      ref: headSha,
      check_name: CHECK_NAME,
      app_id: appId,
      filter: 'all',
      per_page: PAGE_SIZE,
      page,
    });
    runs.push(...data.check_runs);
    if (data.check_runs.length < PAGE_SIZE) {
      return runs;
    }
  }
  return undefined;
}

/** The run that an earlier attempt of the job left open. */
export async function findOpenCheckRun(
  client: RepositoryClient,
  job: Job,
): Promise<CheckRunId | undefined> {
  const subject = subjectOf(job);
  return (await listCheckRuns(client, job.headSha))?.find(
    ({ status, external_id: externalId }) => status !== 'completed' && externalId === subject,
  )?.id;
}

/**
 * Shows the check as running, and returns its ID. An attempt that failed
 * before may have left a run open, which is then used again.
 *
 * @param status What a new run shows. A queued one says that it waits for other jobs.
 */
export async function openCheckRun(
  client: RepositoryClient,
  job: Job,
  status: 'in_progress' | 'queued' = 'in_progress',
): Promise<CheckRunId> {
  const { octokit, repository } = client;
  const open = await findOpenCheckRun(client, job);
  if (open !== undefined) {
    return open;
  }
  const created = await octokit.request('POST /repos/{owner}/{repo}/check-runs', {
    ...repository,
    name: CHECK_NAME,
    head_sha: job.headSha,
    external_id: subjectOf(job),
    status,
    ...(status === 'queued' && { output: waiting() }),
  });
  return created.data.id;
}

/** @param externalId Replaces what the run keeps as its subject. */
export async function completeCheckRun(
  { octokit, repository }: RepositoryClient,
  id: CheckRunId,
  { conclusion, ...output }: CheckResult,
  externalId?: string,
): Promise<void> {
  await octokit.request('PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}', {
    ...repository,
    check_run_id: id,
    ...(externalId !== undefined && { external_id: externalId }),
    status: 'completed',
    conclusion,
    output: { ...output, annotations: [...(output.annotations ?? [])] },
  });
}
