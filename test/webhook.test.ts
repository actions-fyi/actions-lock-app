import { sign } from '@octokit/webhooks-methods';
import { env } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';
import worker from '../src/index.ts';
import type { Job, Probe } from '../src/job.ts';
import type { Secrets } from '../src/secrets.ts';
import { secrets } from './fake-github.ts';

const SHA = 'b'.repeat(40);
const common = {
  installation: { id: 7 },
  repository: { id: 42, name: 'demo', default_branch: 'main', owner: { login: 'octo' } },
};
const job = {
  installationId: 7,
  repository: { id: 42, owner: 'octo', name: 'demo' },
  headSha: SHA,
};

interface Delivery {
  readonly event: string;
  readonly payload: unknown;
  readonly signature?: string;
  readonly missing?: readonly (keyof Secrets)[];
}

async function deliver({
  event,
  payload,
  signature,
  missing = [],
}: Delivery): Promise<{ readonly status: number; readonly jobs: readonly (Job | Probe)[] }> {
  const body = JSON.stringify(payload);
  const send = vi.spyOn(env.JOBS, 'send').mockResolvedValue({} as QueueSendResponse);
  send.mockClear();
  const request = new Request<unknown, IncomingRequestCfProperties>('https://example.com/webhook', {
    method: 'POST',
    headers: {
      'x-github-event': event,
      'x-hub-signature-256': signature ?? (await sign(secrets.GITHUB_WEBHOOK_SECRET, body)),
    },
    body,
  });
  const response = await worker.fetch(request, {
    ...env,
    JOBS: env.JOBS,
    ...secrets,
    ...Object.fromEntries(missing.map((name) => [name, undefined])),
  });
  return { status: response.status, jobs: send.mock.calls.map(([sent]) => sent) };
}

function pullRequest(action: string, changes = {}, minutesAgo = 0): Delivery {
  const updatedAt = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  const pull = { number: 5, head: { sha: SHA }, updated_at: updatedAt };
  const payload = { ...common, action, changes, pull_request: pull };
  return { event: 'pull_request', payload };
}

function push(path: string, fields = {}): Delivery {
  const commits = [{ added: [], modified: [path], removed: [] }];
  const payload = { ref: 'refs/heads/main', after: SHA, deleted: false, forced: false, commits };
  return { event: 'push', payload: { ...common, ...payload, ...fields } };
}

function checkRun(action: string, externalId: string | null): Delivery {
  const run = { head_sha: SHA, external_id: externalId };
  return { event: 'check_run', payload: { ...common, action, check_run: run } };
}

const WORKFLOW = '.github/workflows/ci.yml';

describe('a webhook', () => {
  it.each([
    ['an opened pull request', pullRequest('opened'), { ...job, pullNumber: 5 }],
    [
      'a webhook that was sent again later',
      pullRequest('opened', {}, 10),
      { ...job, pullNumber: 5, isLate: true },
    ],
    ['new commits', pullRequest('synchronize'), { ...job, pullNumber: 5 }],
    ['another target branch', pullRequest('edited', { base: {} }), { ...job, pullNumber: 5 }],
    ['a push that changes a workflow', push(WORKFLOW), job],
    ['a push that changes an action', push('tools/build/action.yaml'), job],
    ['a forced push, which hides changes', push('README.md', { forced: true }), job],
    ['a re-run for a pull request', checkRun('rerequested', 'pull/5'), { ...job, pullNumber: 5 }],
    [
      'a commit in a merge queue, whatever it changes',
      push('README.md', { ref: 'refs/heads/gh-readonly-queue/release/v1/pr-5-0a1b' }),
      { ...job, queuedFor: 'release/v1' },
    ],
    [
      'a re-run for a merge queue',
      checkRun('rerequested', 'queue/release/v1'),
      { ...job, queuedFor: 'release/v1' },
    ],
    ['a re-run for a push', checkRun('rerequested', 'push'), job],
    [
      'a re-run of a check that showed another one’s result',
      checkRun('rerequested', 'pull/5:held'),
      { ...job, pullNumber: 5 },
    ],
  ])('queues a job for %s', async (_, delivery, expected) => {
    expect(await deliver(delivery)).toEqual({ status: 202, jobs: [expected] });
  });

  it.each([
    ['a closed pull request', pullRequest('closed')],
    ['a new title', pullRequest('edited', { title: {} })],
    ['a push that changes other files', push('README.md')],
    ['a push to another branch', push(WORKFLOW, { ref: 'refs/heads/topic' })],
    ['a deleted branch', push(WORKFLOW, { deleted: true })],
    [
      'a deleted branch of a merge queue',
      push(WORKFLOW, { ref: 'refs/heads/gh-readonly-queue/main/pr-5-0a1b', deleted: true }),
    ],
    ['a completed check', checkRun('completed', 'pull/5')],
    ['a check with an unknown subject', checkRun('rerequested', 'pull/x')],
    ['an event it does not handle', { event: 'ping', payload: { zen: 'Keep it simple.' } }],
  ])('queues nothing for %s', async (_, delivery) => {
    expect(await deliver(delivery)).toEqual({ status: 200, jobs: [] });
  });

  it.each([
    ['wrong', `sha256=${'0'.repeat(64)}`],
    ['malformed', 'sha256=x'],
    ['missing', ''],
  ])('is refused when its signature is %s', async (_, signature) => {
    const delivery = { ...pullRequest('opened'), signature };
    expect(await deliver(delivery)).toEqual({ status: 401, jobs: [] });
  });

  it.each(['GITHUB_APP_ID', 'GITHUB_PRIVATE_KEY', 'GITHUB_WEBHOOK_SECRET'] as const)(
    'is refused while %s is missing',
    async (name) => {
      const delivery = { ...pullRequest('opened'), missing: [name] };
      expect(await deliver(delivery)).toEqual({ status: 503, jobs: [] });
    },
  );
});

describe('the version', () => {
  it('is the one that answers', async () => {
    const request = new Request<unknown, IncomingRequestCfProperties>(
      'https://example.com/version',
    );
    const response = await worker.fetch(request, env);
    expect(await response.text()).toBe(env.VERSION.id);
  });
});

describe('an address', () => {
  it.each([
    ['GET', '/webhook', 'POST'],
    ['PUT', '/marketplace', 'POST'],
    ['POST', '/version', 'GET, HEAD'],
    ['POST', '/status/checks', 'GET, HEAD'],
  ])('refuses %s %s and names what it allows', async (method, path, allow) => {
    const url = `https://example.com${path}`;
    const request = new Request<unknown, IncomingRequestCfProperties>(url, { method });
    const { status, headers } = await worker.fetch(request, { ...env, ...secrets });
    expect([status, headers.get('allow')]).toEqual([405, allow]);
  });
});

describe('the start page', () => {
  const open = (url: string): Promise<Response> =>
    worker.fetch(new Request<unknown, IncomingRequestCfProperties>(url), env);

  it('drops the query string, for a website that serves only the path', async () => {
    const response = await open('https://example.com/?ref=x');
    expect([response.status, response.headers.get('location')]).toEqual([302, '/']);
  });

  it.each(['https://example.com/', 'https://example.com/other?ref=x'])(
    'is not looked for at %s',
    async (url) => {
      expect((await open(url)).status).toBe(404);
    },
  );
});

describe('the job of a personal repository', () => {
  it('says that there are no custom properties to read', async () => {
    const owner = { login: 'octo', type: 'User' };
    const { event, payload } = pullRequest('opened');
    const repository = { ...common.repository, owner };
    const { jobs } = await deliver({ event, payload: { ...(payload as object), repository } });
    expect(jobs).toEqual([
      { ...job, repository: { ...job.repository, isPersonal: true }, pullNumber: 5 },
    ]);
  });
});

describe('an order on GitHub Marketplace', () => {
  const SECRET = 'marketplace secret';
  const order = {
    action: 'purchased',
    sender: { login: 'mona', email: 'mona@example.com' },
    marketplace_purchase: {
      account: { login: 'octo', organization_billing_email: 'billing@example.com' },
      plan: { name: 'Free' },
    },
  };

  async function send(
    event: string,
    signedWith: string,
    marketplace: Partial<Secrets>,
  ): Promise<{ readonly status: number; readonly logs: readonly unknown[] }> {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    log.mockClear();
    const body = JSON.stringify(order);
    const request = new Request<unknown, IncomingRequestCfProperties>(
      'https://example.com/marketplace',
      {
        method: 'POST',
        headers: { 'x-github-event': event, 'x-hub-signature-256': await sign(signedWith, body) },
        body,
      },
    );
    const { status } = await worker.fetch(request, { ...env, ...secrets, ...marketplace });
    const logs = log.mock.calls.flat();
    log.mockRestore();
    return { status, logs };
  }

  const configured = { GITHUB_MARKETPLACE_SECRET: SECRET };

  it('is logged without the customer', async () => {
    expect(await send('marketplace_purchase', SECRET, configured)).toEqual({
      status: 200,
      logs: [{ outcome: 'order', action: 'purchased', plan: 'Free' }],
    });
  });

  it.each([
    [
      'is refused with the secret of the other webhook',
      secrets.GITHUB_WEBHOOK_SECRET,
      configured,
      401,
    ],
    ['is refused in an app without a listing', SECRET, {}, 503],
  ])('%s', async (_, signedWith, marketplace, status) => {
    expect(await send('marketplace_purchase', signedWith, marketplace)).toEqual({
      status,
      logs: [],
    });
  });

  it('isn’t logged for another event, such as the first ping', async () => {
    expect(await send('ping', SECRET, configured)).toEqual({ status: 200, logs: [] });
  });
});
