import { listCheckRuns, type CheckRun, type CheckRunId } from './check-run.ts';
import type { RepositoryClient } from './github.ts';
import { parseSubject, subjectOf, type Job } from './job.ts';

/** The conclusions that let a required check pass. */
const PASSING: readonly (string | null)[] = ['success', 'neutral', 'skipped'];
/** More than a commit ever has without someone working at it. */
const MAX_RECHECKS = 10;

/** The newest run of each subject, by what the run names as its subject. */
function newestBySubject(runs: readonly CheckRun[]): ReadonlyMap<string, CheckRun> {
  const newest = new Map<string, CheckRun>();
  for (const run of runs) {
    const subject = run.external_id ?? '';
    const known = newest.get(subject);
    if (!known || known.id < run.id) {
      newest.set(subject, run);
    }
  }
  return newest;
}

/**
 * Whether a run stands for a result that a newer passing run must not cover.
 * One that is still running counts when it started first: GitHub may show the
 * run that started last, or the one that ended last.
 */
function isCovered(run: CheckRun, own: CheckRunId): boolean {
  return run.status === 'completed' ? !PASSING.includes(run.conclusion) : run.id < own;
}

/** Whether the pull request still is about the commit. A closed one gets a check when it opens again. */
async function isCurrent(
  { octokit, repository }: RepositoryClient,
  pullNumber: number,
  headSha: string,
): Promise<boolean> {
  const { data: pull } = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
    ...repository,
    pull_number: pullNumber,
  });
  return pull.state === 'open' && pull.head.sha === headSha;
}

/**
 * The other checks of the job's commit to run again after this one passed.
 *
 * GitHub keeps one result per commit and check name, and a commit can be
 * checked for several pull requests, a push and a merge queue, with different
 * results. The result people see has to be the worst of them, so every check
 * that did not pass runs again and becomes the newest one.
 *
 * @param own The run of this job, which has to be completed already.
 * @returns Undefined when there are too many to tell, so that nothing may pass.
 */
export async function findRechecks(
  client: RepositoryClient,
  job: Job,
  own: CheckRunId,
): Promise<readonly Job[] | undefined> {
  const runs = await listCheckRuns(client, job.headSha);
  if (!runs) {
    return undefined;
  }
  const { installationId, repository, headSha } = job;
  const others = [...newestBySubject(runs)]
    .filter(([subject, run]) => subject !== subjectOf(job) && isCovered(run, own))
    .flatMap(([subject]) => parseSubject(subject) ?? []);
  if (others.length > MAX_RECHECKS) {
    return undefined;
  }
  const current = await Promise.all(
    others.map(
      async ({ pullNumber }) =>
        pullNumber === undefined || (await isCurrent(client, pullNumber, headSha)),
    ),
  );
  return others
    .filter((_, index) => current[index])
    .map((subject) => ({ installationId, repository, headSha, ...subject }));
}
