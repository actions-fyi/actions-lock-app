import { bindings, defineConfig, triggers } from 'cf/config';
import * as entrypoint from './src/index.ts' with { type: 'cf-worker' };
import type { Job } from './src/job.ts';

// This file can't import values from src: the development server then refuses to serve those files.
const JOB_QUEUE = 'actions-lock-jobs';
/** Gets the jobs whose attempts all failed, so that their check can be ended. */
const FAILED_JOB_QUEUE = 'actions-lock-failed-jobs';
const MAX_RETRIES = 3;
/**
 * The jobs that run at once, for all installations together. A job takes about
 * four seconds, so this is enough for about 150 a minute.
 */
const MAX_CONCURRENT_JOBS = 10;
/**
 * The jobs one installation may start a minute. That leaves most of the room
 * above to the others. At about 20 points for a job, it takes 600 of the 900
 * points GitHub allows a minute. The rest is for showing about 40 further
 * checks as waiting, at about 7 points each.
 */
const JOBS_PER_MINUTE = 30;
/** How often lost webhooks are looked for. RESEND_INTERVAL in src/settings.ts has to match. */
const RESEND_SCHEDULE = '*/10 * * * *';

export default defineConfig({
  worker: {
    name: 'actions-lock-app',
    entrypoint,
    compatibilityDate: '2026-12-17',
    // The only address: with a domain, the Worker gets none on workers.dev.
    domains: ['lock.actions.fyi'],
    observability: {
      enabled: true,
      logs: { enabled: true },
      traces: { enabled: true, headSamplingRate: 0.05 },
    },
    env: {
      JOBS: bindings.queue<Job>({ name: JOB_QUEUE }),
      // Being bound also makes the deployment create the queue.
      FAILED_JOBS: bindings.queue<Job>({ name: FAILED_JOB_QUEUE }),
      FAILED_JOB_QUEUE: bindings.text(FAILED_JOB_QUEUE),
      // Counts the jobs of each installation, roughly and per Cloudflare location. The
      // namespace is any number that nothing else in the Cloudflare account uses.
      INSTALLATION_LIMIT: bindings.rateLimit({
        namespace: '6417192',
        simple: { limit: JOBS_PER_MINUTE, period: 60 },
      }),
      // The secrets are in src/secrets.ts: declared here, they would block the first deployment.
    },
    triggers: [
      // One job at a time, so that each has the limits of an invocation to itself.
      triggers.queue({
        name: JOB_QUEUE,
        maxBatchSize: 1,
        maxConcurrency: MAX_CONCURRENT_JOBS,
        maxRetries: MAX_RETRIES,
        deadLetterQueue: FAILED_JOB_QUEUE,
      }),
      triggers.queue({
        name: FAILED_JOB_QUEUE,
        maxBatchSize: 1,
        maxRetries: MAX_RETRIES,
      }),
      triggers.scheduled({ schedule: RESEND_SCHEDULE }),
    ],
  },
});
