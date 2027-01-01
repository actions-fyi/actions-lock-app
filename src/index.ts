import { causeOfOwnRequest, describeError, FailedJobError, type Cause } from './cause.ts';
import { delayAfterRateLimit, delayOverLimit } from './delays.ts';
import { subjectOf, type Job, type Probe } from './job.ts';
import { RateLimitError } from './rate-limit.ts';
import { resendLostDeliveries } from './resend.ts';
import { announce, giveUp, runJob } from './run-job.ts';
import { hasSecrets, type Secrets } from './secrets.ts';
import { MAX_RATE_LIMITED, RETRY_DELAYS } from './settings.ts';
import { answerStatus, PROBED, SEARCHED, SEARCH_FAILED, statusPart } from './status.ts';
import { receiveOrder, receiveWebhook } from './webhook.ts';

type AppEnv = Env & Partial<Secrets>;

const WEBHOOK_PATH = '/webhook';
/** Has a secret of its own, because it's set up in the Marketplace listing, not in the GitHub App. */
const MARKETPLACE_PATH = '/marketplace';
/** Names the version that answers, for the live test. */
const VERSION_PATH = '/version';

/** How long a probe may wait in the queue before the checks count as delayed, in milliseconds. */
const MAX_WAIT = 2 * 60 * 1000;

/** Logs how long the probe waited. Jobs that were put off don't hold it up, as they have a delay. */
function receiveProbe(message: Message<unknown>): void {
  const waited = Date.now() - message.timestamp.getTime();
  const fault = waited > MAX_WAIT && { cause: 'app' satisfies Cause };
  console.log({ part: 'checks', outcome: PROBED, ...fault, milliseconds: waited });
  message.ack();
}

/** Logs name the job and how it went, never what a repository contains. */
async function handle(message: Message<Job>, hasFailed: boolean, env: AppEnv): Promise<void> {
  const { failures = 0, cause: lastCause, ...job } = message.body;
  const queue = hasFailed ? env.FAILED_JOBS : env.JOBS;
  const start = Date.now();
  const about = {
    part: 'checks',
    installation: job.installationId,
    repository: job.repository.id,
    subject: subjectOf(job),
    commit: job.headSha,
    attempt: failures + message.attempts,
  };
  // The app repeats a failed job with a copy. So when Cloudflare repeats one, or
  // moves it to the failed jobs without a cause, the attempt before was stopped,
  // for example at the CPU limit, and could not log anything.
  if (message.attempts > 1 || (hasFailed && lastCause === undefined)) {
    console.error({ ...about, outcome: 'interrupted', cause: 'app' satisfies Cause });
  }
  const cause = lastCause ?? (hasFailed ? 'app' : undefined);
  const history = { ...(failures && { failures }), ...(cause && { cause }) };
  // A delayed copy instead of a retry: being put off is no failed attempt, and
  // nothing runs in the meantime.
  const putOff = async (later: Job, delaySeconds: number, outcome: string): Promise<void> => {
    await queue.send({ ...later, ...history }, { delaySeconds });
    message.ack();
    console.log({ ...about, outcome, delaySeconds });
  };
  try {
    if (!hasSecrets(env)) {
      throw new Error('The secrets are not set');
    }
    if (!hasFailed) {
      const { success } = await env.INSTALLATION_LIMIT.limit({ key: String(job.installationId) });
      if (!success) {
        // Once is enough, as the run stays open until the job ends it.
        if (job.postponed === undefined && !(await announce(job, env))) {
          console.log({ ...about, outcome: 'off' });
          message.ack();
          return;
        }
        const postponed = (job.postponed ?? 0) + 1;
        await putOff({ ...job, postponed }, delayOverLimit(postponed), 'postponed');
        return;
      }
    }
    const outcome = await (hasFailed
      ? giveUp(job, env, cause ?? 'app')
      : runJob(job, env, (later, delaySeconds) => env.JOBS.send(later, { delaySeconds })));
    console.log({ ...about, ...outcome, milliseconds: Date.now() - start });
    message.ack();
  } catch (error) {
    const rateLimited = job.rateLimited ?? 0;
    const pause = error instanceof RateLimitError ? delayAfterRateLimit(error, rateLimited) : 0;
    if (error instanceof RateLimitError && rateLimited < MAX_RATE_LIMITED) {
      await putOff({ ...job, rateLimited: rateLimited + 1 }, pause, 'rate-limited');
      return;
    }
    const isKnown = error instanceof FailedJobError;
    const fault = error instanceof RateLimitError ? 'limit' : isKnown ? error.fault : 'app';
    const reason = isKnown ? error.message : describeError(error);
    console.error({ ...about, outcome: 'error', cause: fault, error: reason });
    const delay = RETRY_DELAYS[failures];
    if (delay !== undefined) {
      const again = { ...job, failures: failures + 1, cause: fault };
      await queue.send(again, { delaySeconds: Math.max(delay, pause) });
    } else if (!hasFailed) {
      await env.FAILED_JOBS.send({ ...job, cause: fault });
    }
    message.ack();
  }
}

function isJob(message: Message<Job | Probe>): message is Message<Job> {
  return !('isProbe' in message.body);
}

export default {
  async fetch(request, env): Promise<Response> {
    const { pathname, search } = new URL(request.url);
    if (pathname === VERSION_PATH) {
      return new Response(env.VERSION.id, { headers: { 'cache-control': 'no-store' } });
    }
    // A website on the same domain can take over "/", but a Cloudflare route for
    // that path matches no query string, so links like /?ref=x end up here.
    if (pathname === '/' && search !== '') {
      return new Response(null, { status: 302, headers: { location: '/' } });
    }
    const part = statusPart(pathname);
    if (part && (request.method === 'GET' || request.method === 'HEAD')) {
      return await answerStatus(request, part, env);
    }
    if (part) {
      return new Response('Method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
    }
    if (pathname !== WEBHOOK_PATH && pathname !== MARKETPLACE_PATH) {
      return new Response('Not found', { status: 404 });
    }
    if (request.method !== 'POST') {
      return new Response('Method not allowed', { status: 405, headers: { allow: 'POST' } });
    }
    return pathname === WEBHOOK_PATH
      ? await receiveWebhook(request, env)
      : await receiveOrder(request, env);
  },

  async queue(batch, env): Promise<void> {
    const hasFailed = batch.queue === env.FAILED_JOB_QUEUE;
    await Promise.all(
      batch.messages.map(async (message) => {
        if (isJob(message)) {
          await handle(message, hasFailed, env);
        } else if (hasFailed) {
          message.ack();
        } else {
          receiveProbe(message);
        }
      }),
    );
  },

  async scheduled({ scheduledTime }, env): Promise<void> {
    try {
      await env.JOBS.send({ isProbe: true });
    } catch (error) {
      const fault = { cause: 'app' satisfies Cause, error: describeError(error) };
      console.error({ part: 'checks', outcome: 'error', ...fault });
    }
    try {
      if (!hasSecrets(env)) {
        throw new Error('The secrets are not set');
      }
      const result = await resendLostDeliveries(env, scheduledTime);
      console.log({ part: 'events', outcome: SEARCHED, ...result });
    } catch (error) {
      const fault = { cause: causeOfOwnRequest(error), error: describeError(error) };
      console.error({ part: 'events', outcome: SEARCH_FAILED, ...fault });
    }
  },
} satisfies ExportedHandler<AppEnv, Job | Probe>;
