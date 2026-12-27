/** One commit to check. It is all a queue message holds. */
export interface Job {
  readonly installationId: number;
  readonly repository: {
    readonly id: number;
    readonly owner: string;
    readonly name: string;
  };
  readonly headSha: string;
  /** Absent for a commit on the default branch. */
  readonly pullNumber?: number;
}

const PULL_PREFIX = 'pull/';
const PUSH = 'push';

/** Names what a job checks. The check run keeps it, so that a re-run can find it. */
export function subjectOf({ pullNumber }: Pick<Job, 'pullNumber'>): string {
  return pullNumber === undefined ? PUSH : `${PULL_PREFIX}${pullNumber}`;
}

/** Reads {@link subjectOf} back. Undefined when the text is something else. */
export function parseSubject(text: string): Pick<Job, 'pullNumber'> | undefined {
  if (text === PUSH) {
    return {};
  }
  const pullNumber = text.startsWith(PULL_PREFIX) ? Number(text.slice(PULL_PREFIX.length)) : 0;
  return Number.isSafeInteger(pullNumber) && pullNumber > 0 ? { pullNumber } : undefined;
}
