/** One commit to check. It is all a queue message holds. */
export interface Job {
  readonly installationId: number;
  readonly repository: {
    readonly id: number;
    readonly owner: string;
    readonly name: string;
  };
  readonly headSha: string;
  /** Absent for a commit that belongs to no single pull request. */
  readonly pullNumber?: number;
  /** The branch that a merge queue wants to add the commit to. */
  readonly queuedFor?: string;
}

const PULL_PREFIX = 'pull/';
const QUEUE_PREFIX = 'queue/';
const PUSH = 'push';

type Subject = Pick<Job, 'pullNumber' | 'queuedFor'>;

/** Names what a job checks. The check run keeps it, so that a re-run can find it. */
export function subjectOf({ pullNumber, queuedFor }: Subject): string {
  if (queuedFor !== undefined) {
    return `${QUEUE_PREFIX}${queuedFor}`;
  }
  return pullNumber === undefined ? PUSH : `${PULL_PREFIX}${pullNumber}`;
}

/** Reads {@link subjectOf} back. Undefined when the text is something else. */
export function parseSubject(text: string): Subject | undefined {
  if (text === PUSH) {
    return {};
  }
  if (text.startsWith(QUEUE_PREFIX)) {
    return { queuedFor: text.slice(QUEUE_PREFIX.length) };
  }
  const pullNumber = text.startsWith(PULL_PREFIX) ? Number(text.slice(PULL_PREFIX.length)) : 0;
  return Number.isSafeInteger(pullNumber) && pullNumber > 0 ? { pullNumber } : undefined;
}
