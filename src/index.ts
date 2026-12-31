import { delayAfterRateLimit, delayOverLimit } from './delays.ts';
import { subjectOf, type Job } from './job.ts';
import { RateLimitError } from './rate-limit.ts';
import { resendLostDeliveries } from './resend.ts';
import { announce, giveUp, runJob } from './run-job.ts';
import { hasSecrets, type Secrets } from './secrets.ts';
import { MAX_RATE_LIMITED, RETRY_DELAYS } from './settings.ts';
import { receiveOrder, receiveWebhook } from './webhook.ts';

type AppEnv = Env & Partial<Secrets>;

const WEBHOOK_PATH = '/webhook';
/** Has a secret of its own, because it's set up in the Marketplace listing, not in the GitHub App. */
const MARKETPLACE_PATH = '/marketplace';
/** Names the version that answers, for the live test. */
const VERSION_PATH = '/version';

/** Logs name the job and how it went, never what a repository contains. */
async function handle(message: Message<Job>, hasFailed: boolean, env: AppEnv): Promise<void> {
  const job = message.body;
  const queue = hasFailed ? env.FAILED_JOBS : env.JOBS;
  const start = Date.now();
  const about = {
    installation: job.installationId,
    repository: job.repository.id,
    subject: subjectOf(job),
    commit: job.headSha,
    attempt: message.attempts,
  };
  // A delayed copy instead of a retry: being put off is no failed attempt, and
  // nothing runs in the meantime.
  const putOff = async (later: Job, delaySeconds: number, outcome: string): Promise<void> => {
    await queue.send(later, { delaySeconds });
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
      ? giveUp(job, env)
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
    const { name, message: reason } = error instanceof Error ? error : new Error(String(error));
    console.error({ ...about, outcome: 'error', error: `${name}: ${reason}` });
    const delaySeconds = Math.max(RETRY_DELAYS[message.attempts - 1] ?? 0, pause);
    message.retry({ delaySeconds });
  }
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
    await Promise.all(batch.messages.map((message) => handle(message, hasFailed, env)));
  },

  async scheduled({ scheduledTime }, env): Promise<void> {
    if (!hasSecrets(env)) {
      console.error({ outcome: 'error', error: 'The secrets are not set' });
      return;
    }
    console.log({ outcome: 'resent', ...(await resendLostDeliveries(env, scheduledTime)) });
  },
} satisfies ExportedHandler<AppEnv, Job>;
