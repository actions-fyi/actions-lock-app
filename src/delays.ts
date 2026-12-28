import type { RateLimitError } from './rate-limit.ts';

/** The shortest wait of a job whose installation had too many, in seconds. */
const MIN_POSTPONEMENT = 10;
/** Jobs that were put off together come back spread over this many seconds. */
const SPREAD = 60;
/** Where the spread stops growing for jobs that are put off again and again. */
const MAX_SPREAD = 5 * 60;
/** What GitHub asks for at least when it names no time. */
const MIN_PAUSE = 60;
/** The longest wait after a rate limit without a time. GitHub's own limits reset every hour. */
const MAX_PAUSE = 60 * 60;
/** Cloudflare delays no message for longer. */
const MAX_DELAY = 24 * 60 * 60;

function randomUpTo(seconds: number): number {
  return Math.floor(Math.random() * (seconds + 1));
}

/** @param times How often the job was put off, this time included. */
export function delayOverLimit(times: number): number {
  return MIN_POSTPONEMENT + randomUpTo(Math.min(SPREAD * times, MAX_SPREAD));
}

/** @param before How often GitHub's limits had put off the job before. */
export function delayAfterRateLimit({ seconds }: RateLimitError, before: number): number {
  const pause = Math.ceil(seconds ?? Math.min(MIN_PAUSE * 2 ** before, MAX_PAUSE));
  return Math.min(pause + randomUpTo(SPREAD), MAX_DELAY);
}
