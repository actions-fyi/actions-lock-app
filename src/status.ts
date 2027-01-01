import { describeError, type Cause } from './cause.ts';
import { RESEND_INTERVAL } from './settings.ts';

/** The part of the app that a log line is about. */
export type Part = 'events' | 'checks';

/** What the app's log lines say, counted. A field is null where the lines don't have it. */
interface Entry extends Record<string, unknown> {
  readonly part: Part | null;
  readonly outcome: string | null;
  readonly cause: Cause | null;
}

interface Status {
  readonly isFine: boolean;
  readonly reason: string;
}

/** The test app has no access to the logs. */
type StatusEnv = Pick<Env, 'WORKER_NAME'> & { readonly LOGS?: AnalyticsSQLBinding };

const PATHS: ReadonlyMap<string, Part> = new Map([
  ['/status/events', 'events'],
  ['/status/checks', 'checks'],
]);

/**
 * How far back the status looks, in milliseconds. A service that asks every five
 * minutes sees each fault, even one that was over right away. The same time is
 * enough for the next scheduled run to start and for its log lines to arrive.
 */
const WINDOW = RESEND_INTERVAL + 2 * 60 * 1000;
/** How long an answer is used again, in seconds. Anyone can ask, and each query costs something. */
const MAX_AGE = 60;
/** The waits before the query is tried again, in milliseconds. */
const QUERY_DELAYS: readonly number[] = [200, 1000];
/** How long the query may take with all attempts, in milliseconds. A monitoring service doesn't wait for ever. */
const QUERY_TIMEOUT = 5000;

/** The outcome of a finished search for lost webhooks. */
export const SEARCHED = 'resent';
/** The outcome of a search for lost webhooks that failed. */
export const SEARCH_FAILED = 'search-failed';
/** The outcome of a probe that came through the queue. */
export const PROBED = 'probe';

/** The binding can read the logs of every Worker in the account, so the name has to be in here. */
const QUERY = `
  SELECT attributes['part'] AS part, attributes['outcome'] AS outcome, attributes['cause'] AS cause,
    COUNT(*) AS entries
  FROM logs.workersLogs
  WHERE timestamp >= $since AND scriptName = $worker AND (
    attributes['cause'] = 'app'
    OR attributes['outcome'] = '${SEARCHED}'
    OR attributes['outcome'] = '${SEARCH_FAILED}'
    OR attributes['outcome'] = '${PROBED}'
  )
  GROUP BY attributes['part'], attributes['outcome'], attributes['cause']`;

async function readEntries(logs: AnalyticsSQLBinding, worker: string): Promise<readonly Entry[]> {
  const since = new Date(Date.now() - WINDOW).toISOString();
  for (let attempt = 0; ; attempt++) {
    try {
      const params = { since, worker };
      return (await logs.query<Entry>({ query: QUERY, params })).data;
    } catch (error) {
      const delay = QUERY_DELAYS[attempt];
      const { retryable } = (error ?? {}) as { readonly retryable?: unknown };
      if (delay === undefined || retryable !== true) {
        throw error;
      }
      await scheduler.wait(delay);
    }
  }
}

function eventsStatus(entries: readonly Entry[]): Status {
  const faults = entries.filter(({ part, cause }) => part === 'events' && cause === 'app');
  if (faults.some(({ outcome }) => outcome !== SEARCH_FAILED)) {
    return { isFine: false, reason: 'Some events did not arrive or arrive late' };
  }
  if (faults.length) {
    return { isFine: false, reason: 'The search for lost events failed' };
  }
  const hasSearched = entries.some(
    ({ outcome }) => outcome === SEARCHED || outcome === SEARCH_FAILED,
  );
  return hasSearched
    ? { isFine: true, reason: 'Events arrive' }
    : { isFine: false, reason: 'The search for lost events is overdue' };
}

function checksStatus(entries: readonly Entry[]): Status {
  const probes = entries.filter(({ outcome }) => outcome === PROBED);
  if (!probes.length || probes.some(({ cause }) => cause === 'app')) {
    return { isFine: false, reason: 'Checks are delayed' };
  }
  return entries.some(({ part, cause }) => part === 'checks' && cause === 'app')
    ? { isFine: false, reason: 'Some checks failed because of an error in the app' }
    : { isFine: true, reason: 'Checks run' };
}

/** The part of the app whose status is at this path. */
export function statusPart(pathname: string): Part | undefined {
  return PATHS.get(pathname);
}

async function failAfter(milliseconds: number): Promise<never> {
  await scheduler.wait(milliseconds);
  throw new Error('The logs took too long');
}

async function findStatus(part: Part, { LOGS, WORKER_NAME }: StatusEnv): Promise<Status> {
  if (!LOGS) {
    return { isFine: false, reason: 'This deployment doesn’t report a status' };
  }
  try {
    const entries = await Promise.race([readEntries(LOGS, WORKER_NAME), failAfter(QUERY_TIMEOUT)]);
    return part === 'events' ? eventsStatus(entries) : checksStatus(entries);
  } catch (error) {
    // Without a cause: once the logs can be read again, this is no fault any more.
    console.error({ outcome: 'status-unknown', error: describeError(error) });
    return { isFine: false, reason: 'The status is unknown, because the logs can’t be read' };
  }
}

/**
 * Answers whether a part of the app works: 200 when it does, 503 when it
 * doesn't, with the reason as text. It names no customer.
 *
 * Faults of GitHub or a customer and rate limits don't count. When the logs
 * can't be read, nobody knows whether the app works, which counts as a fault.
 */
export async function answerStatus(
  request: Request,
  part: Part,
  env: StatusEnv,
): Promise<Response> {
  // Without the query string, as it could get around the cache.
  const key = new URL(new URL(request.url).pathname, request.url).href;
  const cached = await caches.default.match(key);
  const status = cached ? await cached.json<Status>() : await findStatus(part, env);
  if (!cached) {
    // The cache may not keep an answer with the status 503, so it gets what the answer says.
    const headers = { 'cache-control': `max-age=${MAX_AGE}` };
    await caches.default.put(key, Response.json(status, { headers }));
  }
  return new Response(request.method === 'HEAD' ? null : `${status.reason}\n`, {
    status: status.isFine ? 200 : 503,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}
