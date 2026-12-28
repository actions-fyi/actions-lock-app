import { listCheckRuns, type CheckRun, type CheckRunId } from './check-run.ts';
import type { RepositoryClient } from './github.ts';
import { parseSubject, readSubject, subjectOf, type Job } from './job.ts';

type Subject = NonNullable<ReturnType<typeof parseSubject>>;

/**
 * What the commit's checks for other subjects say, as far as it keeps this one
 * from showing that it passed.
 */
export type OtherChecks =
  | { readonly kind: 'clear' }
  /** The check for another subject failed. */
  | { readonly kind: 'failed'; readonly subject: Subject }
  /** Another check is running. `startedFirst` tells whether one of them is older than this one. */
  | { readonly kind: 'unfinished'; readonly startedFirst: boolean }
  /** There are too many to tell. */
  | { readonly kind: 'unknown' };

/** The conclusions that let a required check pass. */
const PASSING: readonly (string | null)[] = ['success', 'neutral', 'skipped'];
/** More than a commit ever has without someone working at it. */
const MAX_OTHERS = 10;

interface Other {
  readonly subject: Subject;
  readonly run: CheckRun;
}

/** The newest run of every other subject that is unfinished or failed by itself. */
function findOthers(runs: readonly CheckRun[], job: Job): readonly Other[] {
  const newest = new Map<string, { readonly run: CheckRun; readonly isHeld: boolean }>();
  for (const run of runs) {
    const { subject, isHeld } = readSubject(run.external_id ?? '');
    const known = newest.get(subject);
    if (!known || known.run.id < run.id) {
      newest.set(subject, { run, isHeld });
    }
  }
  newest.delete(subjectOf(job));
  return [...newest].flatMap(([text, { run, isHeld }]) => {
    const subject = parseSubject(text);
    // A held run passed by itself, and only repeats what another one says.
    const counts = run.status !== 'completed' || !(isHeld || PASSING.includes(run.conclusion));
    return subject && counts ? [{ subject, run }] : [];
  });
}

/** Whether the pull request still is about the commit. A closed one gets a check when it opens again. */
export async function isCurrent(
  { octokit, repository }: RepositoryClient,
  { pullNumber }: Subject,
  headSha: string,
): Promise<boolean> {
  if (pullNumber === undefined) {
    return true;
  }
  const { data: pull } = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
    ...repository,
    pull_number: pullNumber,
  });
  return pull.state === 'open' && pull.head.sha === headSha;
}

/**
 * Looks at the checks that the job's commit has for other subjects.
 *
 * GitHub keeps one result per commit and check name, and a commit can be
 * checked for several pull requests, a push and a merge queue, with different
 * results. The result people see has to be the worst of them, so a check must
 * not show that it passed while another one failed or is still running.
 *
 * @param own The run of this job.
 */
export async function readOtherChecks(
  client: RepositoryClient,
  job: Job,
  own: CheckRunId,
): Promise<OtherChecks> {
  const runs = await listCheckRuns(client, job.headSha);
  const found = runs && findOthers(runs, job);
  if (!found || found.length > MAX_OTHERS) {
    return { kind: 'unknown' };
  }
  const current = await Promise.all(
    found.map(({ subject }) => isCurrent(client, subject, job.headSha)),
  );
  const others = found.filter((_, index) => current[index]);
  const failed = others.find(({ run }) => run.status === 'completed');
  if (failed) {
    return { kind: 'failed', subject: failed.subject };
  }
  return others.length
    ? { kind: 'unfinished', startedFirst: others.some(({ run }) => run.id < own) }
    : { kind: 'clear' };
}
