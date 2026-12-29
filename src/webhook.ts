import { verify } from '@octokit/webhooks-methods';
import { parseSubject, type Job } from './job.ts';
import { affectsLockfile } from './paths.ts';
import { hasSecrets, type Secrets } from './secrets.ts';

/** The parts of GitHub's webhook payloads that the app reads. */
interface Payload {
  readonly installation?: { readonly id: number };
  readonly repository?: {
    readonly id: number;
    readonly name: string;
    readonly default_branch: string;
    readonly owner: { readonly login: string; readonly type?: string };
  };
}

interface PullRequestPayload extends Payload {
  readonly action: string;
  /** What an edit changed. It has a base when the target branch is another one. */
  readonly changes?: { readonly base?: unknown };
  readonly pull_request: {
    readonly number: number;
    readonly head: { readonly sha: string };
    readonly updated_at: string;
  };
}

interface PushPayload extends Payload {
  readonly ref: string;
  readonly after: string;
  readonly deleted: boolean;
  readonly forced: boolean;
  readonly commits: readonly {
    readonly added: readonly string[];
    readonly modified: readonly string[];
    readonly removed: readonly string[];
  }[];
}

interface CheckRunPayload extends Payload {
  readonly action: string;
  readonly check_run: { readonly head_sha: string; readonly external_id: string | null };
}

type Target = Omit<Job, 'installationId' | 'repository'>;

/** GitHub sends no larger payloads. */
const MAX_BODY_BYTES = 25 * 1024 * 1024;
/** GitHub lists no more commits than this in a push. */
const MAX_LISTED_COMMITS = 2048;
/** Webhooks that arrive later than this, in milliseconds, were most likely sent again. */
const LATE = 5 * 60 * 1000;
const SIGNATURE = /^sha256=[\da-f]{64}$/;
/**
 * The temporary branches of merge queues, with the branch they merge into.
 * Matches "refs/heads/gh-readonly-queue/main/pr-7-0a1b" → ("main"); rejects "refs/heads/main".
 */
const QUEUE_REF = /^refs\/heads\/gh-readonly-queue\/(.+)\/pr-[^/]+$/;
const PULL_REQUEST_ACTIONS: readonly string[] = ['opened', 'reopened', 'synchronize'];

function pullRequestTarget({
  action,
  changes,
  pull_request: { number, head, updated_at: updatedAt },
}: PullRequestPayload): Target | undefined {
  // A new target branch changes what the pull request changes.
  return PULL_REQUEST_ACTIONS.includes(action) || (action === 'edited' && changes?.base)
    ? {
        headSha: head.sha,
        pullNumber: number,
        ...(Date.now() - Date.parse(updatedAt) > LATE && { isLate: true }),
      }
    : undefined;
}

function pushTarget(payload: PushPayload): Target | undefined {
  const { ref, after, deleted, forced, commits, repository } = payload;
  if (deleted) {
    return undefined;
  }
  // A merge queue waits for the check, whatever the changes are.
  const queuedFor = QUEUE_REF.exec(ref)?.[1];
  if (queuedFor !== undefined) {
    return { headSha: after, queuedFor };
  }
  if (ref !== `refs/heads/${repository?.default_branch}`) {
    return undefined;
  }
  const isListComplete = !forced && commits.length < MAX_LISTED_COMMITS;
  const paths = commits.flatMap(({ added, modified, removed }) => [
    ...added,
    ...modified,
    ...removed,
  ]);
  return !isListComplete || paths.some(affectsLockfile) ? { headSha: after } : undefined;
}

function checkRunTarget({ action, check_run: run }: CheckRunPayload): Target | undefined {
  const subject = action === 'rerequested' && parseSubject(run.external_id ?? '');
  return subject ? { headSha: run.head_sha, ...subject } : undefined;
}

function targetOf(event: string | null, payload: Payload): Target | undefined {
  switch (event) {
    case 'pull_request':
      return pullRequestTarget(payload as PullRequestPayload);
    case 'push':
      return pushTarget(payload as PushPayload);
    case 'check_run':
      return checkRunTarget(payload as CheckRunPayload);
    default:
      return undefined;
  }
}

/**
 * Whether a delivery of this kind can ask for a job. GitHub's list of
 * deliveries has no payloads, so some that turn out to need none pass too.
 */
export function canAskForJob(event: string, action: string | null): boolean {
  switch (event) {
    case 'pull_request':
      return action === 'edited' || PULL_REQUEST_ACTIONS.includes(action ?? '');
    case 'push':
      return true;
    case 'check_run':
      return action === 'rerequested';
    default:
      return false;
  }
}

/** The job an event asks for. Undefined when the app has nothing to do. */
export function jobOf(event: string | null, payload: Payload): Job | undefined {
  const { installation, repository } = payload;
  const target = targetOf(event, payload);
  return installation && repository && target
    ? {
        installationId: installation.id,
        repository: {
          id: repository.id,
          owner: repository.owner.login,
          name: repository.name,
          ...(repository.owner.type === 'User' && { isPersonal: true }),
        },
        ...target,
      }
    : undefined;
}

/**
 * Checks that GitHub sent the request, and queues what it asks for. The work
 * itself takes longer than the 10 seconds GitHub waits for an answer.
 */
export async function receiveWebhook(
  request: Request,
  env: Pick<Env, 'JOBS'> & Partial<Secrets>,
): Promise<Response> {
  if (!hasSecrets(env)) {
    return new Response('The secrets are not set yet', { status: 503 });
  }
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) {
    return new Response('Payload too large', { status: 413 });
  }
  const signature = request.headers.get('x-hub-signature-256') ?? '';
  const body = await request.text();
  if (
    !body ||
    !SIGNATURE.test(signature) ||
    !(await verify(env.GITHUB_WEBHOOK_SECRET, body, signature))
  ) {
    return new Response('Invalid signature', { status: 401 });
  }
  const job = jobOf(request.headers.get('x-github-event'), JSON.parse(body) as Payload);
  if (!job) {
    return new Response('Nothing to do');
  }
  await env.JOBS.send(job);
  return new Response('Queued', { status: 202 });
}
