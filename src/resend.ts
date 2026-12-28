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
  const lost = findLost(attempts);
  const age = ([latest]: Attempts): number => now - Date.parse(latest.delivered_at);

  const abandoned = lost.filter((tries) => tries.length > WAITS.length);
  // Only the first run after the last attempt reports it. Later ones just count it.
  for (const tries of abandoned.filter(
    (given) => age(given) >= 0 && age(given) < RESEND_INTERVAL,
  )) {
    console.error({ ...describe(tries), outcome: 'abandoned' });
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
      const { name, message } = error instanceof Error ? error : new Error(String(error));
      console.error({ ...describe(tries), outcome: 'error', error: `${name}: ${message}` });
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
  };
}
