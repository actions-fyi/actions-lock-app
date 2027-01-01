import { causeOfOwnRequest, describeError, isRefusal, statusOf, type Cause } from './cause.ts';
import { connectApp, type Credentials } from './github.ts';
import { rateLimitOf } from './rate-limit.ts';
import { RESEND_INTERVAL } from './settings.ts';
import { canAskForJob } from './webhook.ts';

type Octokit = Awaited<ReturnType<typeof connectApp>>;

/** The parts of an attempt to deliver a webhook that the app reads from GitHub's list. */
interface Attempt {
  readonly id: number | bigint;
  readonly guid: string;
  readonly delivered_at: string;
  readonly redelivery: boolean;
  readonly status_code: number;
  readonly event: string;
  readonly action: string | null;
  readonly installation_id: number | bigint | null;
  readonly repository_id: number | bigint | null;
}

/** All attempts of one webhook, the newest first. */
type Attempts = readonly [Attempt, ...Attempt[]];

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
/** A bit less than the three days for which GitHub can send a webhook again. */
const MAX_AGE = 71 * HOUR;
const PAGE_SIZE = 100;
const MAX_PAGES = 50;
/**
 * The wait after each failed attempt until the next one. The first is for
 * deliveries that are still on their way, the last ones for long outages.
 */
const WAITS: readonly number[] = [MINUTE, 30 * MINUTE, 2 * HOUR, 8 * HOUR, 24 * HOUR];
/**
 * The most webhooks that one run has sent again. If all are for one installation,
 * half of the jobs start at once and the others can still show that they wait
 * (see JOBS_PER_MINUTE in the config).
 */
const MAX_RESENT = 60;

export interface ResendOutcome {
  /** The attempts that GitHub listed. */
  readonly listed: number;
  /** Whether the list went further back than the run could read. */
  readonly isCut: boolean;
  readonly resent: number;
  /** The webhooks whose next attempt is due, but which GitHub refused or which were too many for this run. */
  readonly left: number;
  /** The webhooks that failed too often to be sent again. */
  readonly abandoned: number;
  /** Set when too many webhooks got lost to send them all again in this run. */
  readonly cause?: Cause;
}

/** Reads "<https://api.github.com/app/hook/deliveries?cursor=v1_42>; rel="next"" → "v1_42". */
function nextCursor(link: string | undefined): string | undefined {
  const url = /<([^>]+)>;\s*rel="next"/.exec(link ?? '')?.[1];
  return (url && new URL(url).searchParams.get('cursor')) || undefined;
}

/**
 * Lists the attempts of the last days, the newest first.
 *
 * It doesn't use GitHub's filter for failed ones: that filter goes by status
 * codes from 400 to 599, and it isn't documented whether every attempt without
 * an answer has one of them.
 */
async function listAttempts(
  octokit: Octokit,
  now: number,
): Promise<{ readonly attempts: readonly Attempt[]; readonly isCut: boolean }> {
  const attempts: Attempt[] = [];
  let cursor: string | undefined;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { data, headers } = await octokit.request('GET /app/hook/deliveries', {
      per_page: PAGE_SIZE,
      ...(cursor !== undefined && { cursor }),
    });
    const recent = data.filter(({ delivered_at: at }) => now - Date.parse(at) < MAX_AGE);
    attempts.push(...recent);
    cursor = nextCursor(headers.link);
    if (cursor === undefined || recent.length < data.length) {
      return { attempts, isCut: false };
    }
  }
  return { attempts, isCut: true };
}

function hasArrived({ status_code: status }: Attempt): boolean {
  return status >= 200 && status < 400;
}

/** The webhooks that the app needs but never got. They keep their GUID when they are sent again. */
function findLost(attempts: readonly Attempt[]): readonly Attempts[] {
  const byGuid = new Map<string, [Attempt, ...Attempt[]]>();
  for (const attempt of attempts) {
    const known = byGuid.get(attempt.guid);
    if (known) {
      known.push(attempt);
    } else {
      byGuid.set(attempt.guid, [attempt]);
    }
  }
  return [...byGuid.values()].filter(
    (tries) =>
      canAskForJob(tries[0].event, tries[0].action) &&
      !tries.some(hasArrived) &&
      // Without the first attempt, the list ends too early to count them.
      tries.some(({ redelivery }) => !redelivery),
  );
}

/** What the logs may say about a webhook: where it belongs, never what it contains. */
function describe([latest, ...earlier]: Attempts): object {
  return {
    delivery: latest.guid,
    installation: latest.installation_id,
    repository: latest.repository_id,
    event: latest.event,
    action: latest.action,
    status: latest.status_code,
    failures: earlier.length + 1,
  };
}

/**
 * Reports the deliveries that failed since the last run, so that a failure shows
 * even if the webhook arrives the next time. The webhooks that the app doesn't
 * need count too: GitHub couldn't reach it with them either.
 *
 * Only GitHub's list can tell. The app doesn't see a webhook that never reached
 * it, and one that it refused may come from anyone.
 */
function reportFailures(attempts: readonly Attempt[], now: number): void {
  const failed = attempts.filter((attempt) => {
    // The newest may still be on their way. The next run looks at them.
    const age = now - Date.parse(attempt.delivered_at) - MINUTE;
    return !hasArrived(attempt) && age >= 0 && age < RESEND_INTERVAL;
  });
  if (failed.length) {
    console.error({
      part: 'events',
      outcome: 'undelivered',
      cause: 'app' satisfies Cause,
      count: failed.length,
      statuses: [...new Set(failed.map(({ status_code: status }) => status))],
    });
  }
}

/**
 * The cause when GitHub doesn't send a webhook again. The app is signed in at
 * that point, so a refusal is about this one webhook. That it got lost was
 * reported before.
 */
function causeOfRefusal(error: unknown): Cause {
  const cause = causeOfOwnRequest(error);
  return cause === 'app' && isRefusal(error) && statusOf(error) !== 401 ? 'github' : cause;
}

/**
 * Asks GitHub to send the webhooks again that never arrived, as it doesn't do
 * so by itself. Everything the run needs to know is in GitHub's list, so it
 * makes no difference how many runs were missed before. A webhook that arrives
 * twice does no harm.
 *
 * @param now When the run was due, so that the runs follow each other without gaps.
 */
export async function resendLostDeliveries(
  credentials: Credentials,
  now: number,
): Promise<ResendOutcome> {
  const octokit = await connectApp(credentials);
  const { attempts, isCut } = await listAttempts(octokit, now);
  reportFailures(attempts, now);
  const lost = findLost(attempts);
  const age = ([latest]: Attempts): number => now - Date.parse(latest.delivered_at);

  const abandoned = lost.filter((tries) => tries.length > WAITS.length);
  // Only the first run after the last attempt reports it. Later ones just count it.
  for (const tries of abandoned.filter(
    (given) => age(given) >= 0 && age(given) < RESEND_INTERVAL,
  )) {
    console.error({
      part: 'events',
      ...describe(tries),
      outcome: 'abandoned',
      cause: 'app' satisfies Cause,
    });
  }

  const due = lost.filter((tries) => age(tries) >= (WAITS[tries.length - 1] ?? Infinity));
  let resent = 0;
  for (const tries of due.slice(0, MAX_RESENT)) {
    try {
      // Octokit's own parameter takes no bigint, which a very high ID is.
      await octokit.request(`POST /app/hook/deliveries/${tries[0].id}/attempts`);
      resent++;
      console.log({ ...describe(tries), outcome: 'resend' });
    } catch (error) {
      console.error({
        part: 'events',
        ...describe(tries),
        outcome: 'error',
        cause: causeOfRefusal(error),
        error: describeError(error),
      });
      if (rateLimitOf(error)) {
        break;
      }
    }
  }
  return {
    listed: attempts.length,
    isCut,
    resent,
    left: due.length - resent,
    abandoned: abandoned.length,
    ...(due.length > MAX_RESENT && { cause: 'app' }),
  };
}
