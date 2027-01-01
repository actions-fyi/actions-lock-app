import { RateLimitError, rateLimitOf } from './rate-limit.ts';

/**
 * Whose fault a failure is. Only `app` counts against the app's status, and
 * everything that fits nowhere else counts as that.
 */
export type Cause = 'app' | 'github' | 'customer' | 'limit';

/** The parts of an error that say what GitHub answered. */
interface Answer {
  readonly status?: unknown;
  /** What a GraphQL query reports in an answer with the status 200. */
  readonly errors?: unknown;
}

interface QueryError {
  readonly type?: unknown;
  readonly extensions?: unknown;
}

function queryErrorsOf(error: unknown): readonly QueryError[] {
  const { errors } = (error ?? {}) as Answer;
  return Array.isArray(errors) ? errors : [];
}

/** The HTTP status of GitHub's answer. Octokit gives an answer that never came the status 500. */
export function statusOf(error: unknown): number | undefined {
  const { status } = (error ?? {}) as Answer;
  return typeof status === 'number' ? status : undefined;
}

/** Whether GitHub gave no answer, or only said that it has an error itself. */
export function isOutage(error: unknown): boolean {
  const errors = queryErrorsOf(error);
  return (
    (statusOf(error) ?? 0) >= 500 ||
    // GitHub names a type for what it refuses, and extensions for a query that is wrong.
    (errors.length > 0 &&
      errors.every(({ type, extensions }) => type === undefined && extensions === undefined))
  );
}

/** Whether GitHub answered, but refused what it was asked. */
export function isRefusal(error: unknown): boolean {
  return !isOutage(error) && (statusOf(error) !== undefined || queryErrorsOf(error).length > 0);
}

/** The cause when the app asked GitHub as itself. No customer is involved, so a refusal is its own fault. */
export function causeOfOwnRequest(error: unknown): Cause {
  if (error instanceof RateLimitError || rateLimitOf(error)) {
    return 'limit';
  }
  return isOutage(error) ? 'github' : 'app';
}

/** GitHub's answers when the app was suspended or removed, or can't reach the repository any more. */
const NO_ACCESS: readonly (number | undefined)[] = [403, 404, 422];

/** The cause when GitHub gave the app no token for a job. A wrong key has the status 401. */
export function causeWithoutToken(error: unknown): Cause {
  const cause = causeOfOwnRequest(error);
  return cause === 'app' && NO_ACCESS.includes(statusOf(error)) ? 'customer' : cause;
}

/** The error as the logs name it. */
export function describeError(error: unknown): string {
  const { name, message } = error instanceof Error ? error : new Error(String(error));
  return `${name}: ${message}`;
}

/** GitHub left questions open that a later attempt may answer. */
export class UnansweredError extends Error {
  override readonly name = 'UnansweredError';
}

/** A job that failed, with the cause. */
export class FailedJobError extends Error {
  override readonly name = 'FailedJobError';

  readonly fault: Cause;

  constructor(fault: Cause, error: unknown) {
    super(describeError(error), { cause: error });
    this.fault = fault;
  }
}
