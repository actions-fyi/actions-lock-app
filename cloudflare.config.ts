import { bindings, defineConfig, triggers } from 'cf/config';
import * as entrypoint from './src/index.ts' with { type: 'cf-worker' };
import type { Job, Probe } from './src/job.ts';

// This file can't import values from src: the development server then refuses to serve those files.
/**
 * How often Cloudflare starts a job again that was stopped before it could end,
 * for example at the limit below. The app repeats failed ones by itself, see
 * RETRY_DELAYS in src/settings.ts.
 */
const MAX_RETRIES = 3;
/**
 * The jobs that run at once, for all installations together. A job takes about
 * four seconds, so this is enough for about 150 a minute.
 */
const MAX_CONCURRENT_JOBS = 10;
/**
 * The jobs one installation may start a minute. That leaves most of the room
 * above to the others. At about 22 points for a job, it takes 660 of the 900
 * points GitHub allows a minute. The rest is for showing about 25 further
 * checks as waiting, at about 9 points each.
 */
const JOBS_PER_MINUTE = 30;
/**
 * The CPU time of one invocation, in milliseconds. Cloudflare stops one that
 * takes longer. The longest job so far took about two seconds. Waiting for
 * GitHub doesn't count.
 */
const MAX_CPU_TIME = 10_000;
/** How often lost webhooks are looked for. RESEND_INTERVAL in src/settings.ts has to match. */
const RESEND_SCHEDULE = '*/5 * * * *';

/**
 * What the app and its test app must not share. The names only have to be unique
 * in one Cloudflare account, so they fit every account.
 */
interface Deployment {
  readonly name: string;
  readonly jobQueue: string;
  /** Gets the jobs whose attempts all failed, so that their check can be ended. */
  readonly failedJobQueue: string;
  /** Any number that nothing else in the Cloudflare account uses. */
  readonly limitNamespace: string;
  /** The file in each repository that holds its settings for the app. */
  readonly configPath: string;
  /** Whether the app says at its status addresses if it works. */
  readonly hasStatus: boolean;
  /** Whether Cloudflare stores every request, with the sender's IP address, and some traces. */
  readonly recordsRequests: boolean;
}

const LIVE: Deployment = {
  name: 'actions-lock-app',
  jobQueue: 'actions-lock-jobs',
  failedJobQueue: 'actions-lock-failed-jobs',
  limitNamespace: '6417192',
  configPath: '.github/actions-lock.yml',
  hasStatus: true,
  recordsRequests: false,
};

/** The app that the live test deploys before each merge. The README describes it. */
const TEST: Deployment = {
  name: 'actions-lock-app-test',
  jobQueue: 'actions-lock-test-jobs',
  failedJobQueue: 'actions-lock-test-failed-jobs',
  limitNamespace: '6417193',
  configPath: '.github/actions-lock-test.yml',
  hasStatus: false,
  // Only the live test uses this app, and the records help to find out why it failed.
  recordsRequests: true,
};

/** The mode of `cf build` and `cf deploy` that selects the test app. Vitest's own is `test`. */
const TEST_MODE = 'live-test';

/** The value of APP_DOMAIN for an address that Cloudflare chooses. */
const NO_DOMAIN = 'workers.dev';

/**
 * Reads the app's own domain from the build variable APP_DOMAIN. With one, the
 * Worker has no address on workers.dev.
 */
function readDomains(): string[] {
  const { APP_DOMAIN: domain, WORKERS_CI: isCloudflareBuild } = process.env;
  if (!domain && isCloudflareBuild) {
    // Going on would take the address away from an app that is in use.
    throw new Error(
      `The build variable APP_DOMAIN is missing. Set it to the app's domain, or to ${NO_DOMAIN}.`,
    );
  }
  return domain && domain !== NO_DOMAIN ? [domain] : [];
}

function configure(deployment: Deployment) {
  const { name, jobQueue, failedJobQueue, limitNamespace, configPath, hasStatus, recordsRequests } =
    deployment;
  return {
    name,
    entrypoint,
    compatibilityDate: '2026-12-17',
    domains: readDomains(),
    limits: { cpuMs: MAX_CPU_TIME },
    // The app's own log lines say how each job went and name no person. Invocation logs add the
    // headers of every request, with the sender's IP address, so the live app has none. Issues
    // groups the errors, and keeps no IP address.
    observability: {
      enabled: true,
      logs: { enabled: true, invocationLogs: recordsRequests },
      traces: { enabled: recordsRequests, headSamplingRate: 0.05 },
      issues: { enabled: true },
    },
    env: {
      JOBS: bindings.queue<Job | Probe>({ name: jobQueue }),
      // Being bound also makes the deployment create the queue.
      FAILED_JOBS: bindings.queue<Job>({ name: failedJobQueue }),
      FAILED_JOB_QUEUE: bindings.text(failedJobQueue),
      // Counts the jobs of each installation, roughly and per Cloudflare location.
      INSTALLATION_LIMIT: bindings.rateLimit({
        namespace: limitNamespace,
        simple: { limit: JOBS_PER_MINUTE, period: 60 },
      }),
      CONFIG_PATH: bindings.text(configPath),
      WORKER_NAME: bindings.text(name),
      // Reads the app's own log lines for its status. It could read those of the account's other
      // Workers as well, so src/status.ts asks for this one by name.
      ...(hasStatus && { LOGS: bindings.analyticsSql() }),
      // Lets the live test see when a new version answers.
      VERSION: bindings.versionMetadata(),
      // The secrets are in src/secrets.ts: declared here, they would block the first deployment.
    },
    triggers: [
      // One job at a time, so that each has the limits of an invocation to itself.
      triggers.queue({
        name: jobQueue,
        maxBatchSize: 1,
        maxConcurrency: MAX_CONCURRENT_JOBS,
        maxRetries: MAX_RETRIES,
        deadLetterQueue: failedJobQueue,
      }),
      triggers.queue({
        name: failedJobQueue,
        maxBatchSize: 1,
        maxRetries: MAX_RETRIES,
      }),
      triggers.scheduled({ schedule: RESEND_SCHEDULE }),
    ],
  };
}

/**
 * Cloudflare's builds deploy to the Worker they are connected to, whatever name
 * is configured here. So a build that is set up with the other one's command
 * would replace the live app with the test app, or the reverse.
 */
function assertConnectedWorker({ name }: Deployment): void {
  const connected = process.env['WRANGLER_CI_OVERRIDE_NAME'];
  if (connected && connected !== name) {
    throw new Error(`This build is for ${name}, but Cloudflare would deploy it to ${connected}.`);
  }
}

export default defineConfig(({ mode }) => {
  const deployment = mode === TEST_MODE ? TEST : LIVE;
  assertConnectedWorker(deployment);
  return { worker: configure(deployment) };
});
