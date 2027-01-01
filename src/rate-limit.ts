/** GitHub's answer that the app has to pause. Every request until then would be refused as well. */
export class RateLimitError extends Error {
  override readonly name = 'RateLimitError';

  /** How long GitHub says to wait. Undefined when it doesn't say. */
  readonly seconds: number | undefined;

  constructor(seconds: number | undefined) {
    super('GitHub reported a rate limit');
    this.seconds = seconds;
  }
}

interface Answer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | number | undefined>>;
  readonly data: unknown;
}

/** What GitHub calls a limit that its headers don't show. */
const SECONDARY_LIMIT = /secondary rate limit/i;

function hasLimitedQuery(data: unknown): boolean {
  const { errors } = (data ?? {}) as { readonly errors?: unknown };
  return (
    Array.isArray(errors) &&
    errors.some((error: { readonly type?: unknown } | null) => error?.type === 'RATE_LIMITED')
  );
}

function secondsToWait(headers: Answer['headers']): number | undefined {
  const after = Number(headers['retry-after'] ?? NaN);
  if (Number.isFinite(after)) {
    return Math.max(after, 0);
  }
  const reset = Number(headers['x-ratelimit-reset'] ?? NaN);
  return String(headers['x-ratelimit-remaining']) === '0' && Number.isFinite(reset)
    ? Math.max(Math.ceil(reset - Date.now() / 1000), 0)
    : undefined;
}

/** Reads a rate limit from one of GitHub's answers. Undefined when it is something else. */
export function rateLimitIn({ status, headers, data }: Answer): RateLimitError | undefined {
  const { message } = (data ?? {}) as { readonly message?: unknown };
  const isLimited =
    status === 429 ||
    // GraphQL reports the limit in an answer that otherwise looks successful.
    hasLimitedQuery(data) ||
    (status === 403 &&
      (headers['retry-after'] !== undefined ||
        String(headers['x-ratelimit-remaining']) === '0' ||
        SECONDARY_LIMIT.test(String(message))));
  return isLimited ? new RateLimitError(secondsToWait(headers)) : undefined;
}

/** Reads a rate limit from the error that Octokit throws for an answer. */
export function rateLimitOf(error: unknown): RateLimitError | undefined {
  const { response } = (error ?? {}) as { readonly response?: Answer };
  return response && rateLimitIn(response);
}
