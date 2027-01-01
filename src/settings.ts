/** The names people see. The GitHub App's own name is not final. */
export const APP_NAME = 'actions-lock';
export const CHECK_NAME = 'Actions Lockfile';

/** The wait before each new attempt of a job that failed, in seconds. After these, the app gives up. */
export const RETRY_DELAYS: readonly number[] = [30, 5 * 60, 30 * 60];

/** How often a job is put off for GitHub's rate limits before that counts as a failed attempt. */
export const MAX_RATE_LIMITED = 10;

/** The time between two searches for lost webhooks, in milliseconds. The config sets the schedule. */
export const RESEND_INTERVAL = 5 * 60 * 1000;

/** How long the app waits for one of GitHub's answers, in milliseconds. */
export const ANSWER_TIMEOUT = 30 * 1000;

/** The requests one job may send to GitHub, far above what a normal one needs. */
export const REQUEST_LIMIT = 500;
