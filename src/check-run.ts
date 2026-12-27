import type { RepositoryClient } from './github.ts';
import { subjectOf, type Job } from './job.ts';
import type { CheckResult } from './report.ts';
import { CHECK_NAME } from './settings.ts';

type CheckRunId = number | bigint;

/**
 * Shows the check as running, and returns its ID. An attempt that failed
 * before may have left a run open, which is then used again.
 */
export async function openCheckRun(
  { octokit, repository, appId }: RepositoryClient,
  job: Job,
): Promise<CheckRunId> {
  const subject = subjectOf(job);
  const { data } = await octokit.request('GET /repos/{owner}/{repo}/commits/{ref}/check-runs', {
    ...repository,
    ref: job.headSha,
    check_name: CHECK_NAME,
    app_id: appId,
  });
  const open = data.check_runs.find(
    ({ status, external_id: externalId }) => status !== 'completed' && externalId === subject,
  );
  if (open) {
    return open.id;
  }
  const created = await octokit.request('POST /repos/{owner}/{repo}/check-runs', {
    ...repository,
    name: CHECK_NAME,
    head_sha: job.headSha,
    external_id: subject,
    status: 'in_progress',
  });
  return created.data.id;
}

export async function completeCheckRun(
  { octokit, repository }: RepositoryClient,
  id: CheckRunId,
  { conclusion, ...output }: CheckResult,
): Promise<void> {
  await octokit.request('PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}', {
    ...repository,
    check_run_id: id,
    status: 'completed',
    conclusion,
    output: { ...output, annotations: [...(output.annotations ?? [])] },
  });
}
