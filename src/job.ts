import type { Cause } from './cause.ts';

/** One commit to check. It is all a queue message holds. */
export interface Job {
  readonly installationId: number;
  readonly repository: {
    readonly id: number;
    readonly owner: string;
    readonly name: string;
    /** Whether it belongs to a user account, which has no custom properties. */
    readonly isPersonal?: boolean;
  };
  readonly headSha: string;
  /** Absent for a commit that belongs to no single pull request. */
  readonly pullNumber?: number;
  /** The branch that a merge queue wants to add the commit to. */
  readonly queuedFor?: string;
  /** Whether its webhook only arrived long after the event, so that the commit may be outdated. */
  readonly isLate?: boolean;
  /** How often the job has waited for another check of its commit. */
  readonly waits?: number;
  /** How often the job was put off because its installation had too many. */
  readonly postponed?: number;
  /** How often the job was put off because GitHub reported a rate limit. */
  readonly rateLimited?: number;
  /** How often the job has failed. */
  readonly failures?: number;
  /** Why it failed the last time. */
  readonly cause?: Cause;
}

/** Goes through the queue like a job, to show that jobs are taken from it. */
export interface Probe {
  readonly isProbe: true;
}

const PULL_PREFIX = 'pull/';
const QUEUE_PREFIX = 'queue/';
const PUSH = 'push';
/** Ends the subject of a run that passed but shows another check's result. No branch name holds a colon. */
const HELD_MARK = ':held';

type Subject = Pick<Job, 'pullNumber' | 'queuedFor'>;

/** Names what a job checks. The check run keeps it, so that a re-run can find it. */
export function subjectOf({ pullNumber, queuedFor }: Subject): string {
  if (queuedFor !== undefined) {
    return `${QUEUE_PREFIX}${queuedFor}`;
  }
  return pullNumber === undefined ? PUSH : `${PULL_PREFIX}${pullNumber}`;
}

/** The subject as a check run keeps it when the run shows another check's result instead of its own. */
export function heldSubject(subject: string): string {
  return `${subject}${HELD_MARK}`;
}

/** Splits what a check run keeps into the subject and whether {@link heldSubject} wrote it. */
export function readSubject(text: string): { readonly subject: string; readonly isHeld: boolean } {
  const isHeld = text.endsWith(HELD_MARK);
  return { subject: isHeld ? text.slice(0, -HELD_MARK.length) : text, isHeld };
}

/** Reads {@link subjectOf} back. Undefined when the text is something else. */
export function parseSubject(marked: string): Subject | undefined {
  const { subject: text } = readSubject(marked);
  if (text === PUSH) {
    return {};
  }
  if (text.startsWith(QUEUE_PREFIX)) {
    return { queuedFor: text.slice(QUEUE_PREFIX.length) };
  }
  const pullNumber = text.startsWith(PULL_PREFIX) ? Number(text.slice(PULL_PREFIX.length)) : 0;
  return Number.isSafeInteger(pullNumber) && pullNumber > 0 ? { pullNumber } : undefined;
}
