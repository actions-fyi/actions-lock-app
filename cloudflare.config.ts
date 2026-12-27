import { bindings, defineConfig, triggers } from 'cf/config';
import * as entrypoint from './src/index.ts' with { type: 'cf-worker' };
import type { Job } from './src/job.ts';

// This file can't import values from src: the development server then refuses to serve those files.
const JOB_QUEUE = 'actions-lock-jobs';
/** Gets the jobs whose attempts all failed, so that their check can be ended. */
const FAILED_JOB_QUEUE = 'actions-lock-failed-jobs';
const MAX_RETRIES = 3;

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
      // Only here so that the deployment creates the queue. The app sends nothing to it itself.
      FAILED_JOBS: bindings.queue<Job>({ name: FAILED_JOB_QUEUE }),
      FAILED_JOB_QUEUE: bindings.text(FAILED_JOB_QUEUE),
      // The secrets are in src/secrets.ts: declared here, they would block the first deployment.
    },
    triggers: [
      // One job at a time, so that each has the limits of an invocation to itself.
      triggers.queue({
        name: JOB_QUEUE,
        maxBatchSize: 1,
        maxRetries: MAX_RETRIES,
        deadLetterQueue: FAILED_JOB_QUEUE,
      }),
      triggers.queue({
        name: FAILED_JOB_QUEUE,
        maxBatchSize: 1,
        maxRetries: MAX_RETRIES,
      }),
    ],
  },
});
