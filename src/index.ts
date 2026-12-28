import { subjectOf, type Job } from './job.ts';
import { giveUp, runJob } from './run-job.ts';
import { hasSecrets, type Secrets } from './secrets.ts';
import { RETRY_DELAYS } from './settings.ts';
import { receiveWebhook } from './webhook.ts';

type AppEnv = Env & Partial<Secrets>;

const WEBHOOK_PATH = '/webhook';

/** Logs name the job and how it went, never what a repository contains. */
async function handle(message: Message<Job>, hasFailed: boolean, env: AppEnv): Promise<void> {
  const job = message.body;
  const start = Date.now();
  const about = {
    installation: job.installationId,
    repository: job.repository.id,
    subject: subjectOf(job),
    commit: job.headSha,
    attempt: message.attempts,
  };
  try {
    if (!hasSecrets(env)) {
      throw new Error('The secrets are not set');
    }
    const outcome = await (hasFailed
      ? giveUp(job, env)
      : runJob(job, env, (later, delaySeconds) => env.JOBS.send(later, { delaySeconds })));
    console.log({ ...about, ...outcome, milliseconds: Date.now() - start });
    message.ack();
  } catch (error) {
    const { name, message: reason } = error instanceof Error ? error : new Error(String(error));
    console.error({ ...about, outcome: 'error', error: `${name}: ${reason}` });
    const delaySeconds = RETRY_DELAYS[message.attempts - 1] ?? 0;
    message.retry({ delaySeconds });
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    if (new URL(request.url).pathname !== WEBHOOK_PATH) {
      return new Response('Not found', { status: 404 });
    }
    return request.method === 'POST'
      ? await receiveWebhook(request, env)
      : new Response('Method not allowed', { status: 405, headers: { allow: 'POST' } });
  },

  async queue(batch, env): Promise<void> {
    const hasFailed = batch.queue === env.FAILED_JOB_QUEUE;
    await Promise.all(batch.messages.map((message) => handle(message, hasFailed, env)));
  },
} satisfies ExportedHandler<AppEnv, Job>;
