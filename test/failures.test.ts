import { createExecutionContext, createMessageBatch, getQueueResult } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { http, HttpResponse, type HttpHandler } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import worker from '../src/index.ts';
import type { Job, Probe } from '../src/job.ts';
import type { Secrets } from '../src/secrets.ts';
import { FakeGitHub, pullRequestJob, secrets } from './fake-github.ts';
import { network } from './setup.ts';

const API = 'https://api.github.com';
const TOKEN = `${API}/app/installations/7/access_tokens`;
const REPOSITORY = `${API}/repos/octo/demo`;
const FILES = `${REPOSITORY}/pulls/5/files`;
const WORKFLOW = '.github/workflows/ci.yml';
const LOCKFILE = '.github/workflows/actions.lock';
const USES =
  'on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n';

function answer(status: number, body: object = { message: 'No' }): () => HttpResponse<object> {
  return () => HttpResponse.json(body, { status });
}

interface RunOptions {
  readonly overrides?: readonly HttpHandler[];
  readonly hasFailed?: boolean;
  /** How often Cloudflare started it, this time included. */
  readonly attempts?: number;
  readonly timestamp?: Date;
  readonly bindings?: Partial<Secrets>;
  readonly github?: FakeGitHub;
}

describe('a job that fails', () => {
  let error: MockInstance<typeof console.error>;
  let log: MockInstance<typeof console.log>;
  let jobs: MockInstance<typeof env.JOBS.send>;
  let failedJobs: MockInstance<typeof env.FAILED_JOBS.send>;

  beforeEach(() => {
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
    jobs = vi.spyOn(env.JOBS, 'send').mockResolvedValue({} as QueueSendResponse);
    failedJobs = vi.spyOn(env.FAILED_JOBS, 'send').mockResolvedValue({} as QueueSendResponse);
  });
  afterEach(() => vi.restoreAllMocks());

  async function run(body: Job | Probe, options: RunOptions = {}): Promise<void> {
    const { overrides = [], hasFailed = false, attempts = 1, bindings = secrets } = options;
    const { timestamp = new Date(), github = new FakeGitHub({ changed: [WORKFLOW] }) } = options;
    network.use(...overrides, ...github.handlers);
    const queue = hasFailed ? env.FAILED_JOB_QUEUE : 'actions-lock-jobs';
    const batch = createMessageBatch(queue, [{ id: 'message', timestamp, attempts, body }]);
    const INSTALLATION_LIMIT: RateLimit = { limit: () => Promise.resolve({ success: true }) };
    await worker.queue(batch, { ...env, INSTALLATION_LIMIT, ...bindings });
    const { explicitAcks } = await getQueueResult(batch, createExecutionContext());
    expect(explicitAcks).toHaveLength(1);
  }

  const gone = http.get(REPOSITORY, answer(404));
  const wrongQuery = { errors: [{ message: 'No field', extensions: { code: 'undefinedField' } }] };

  it.each<[string, string, readonly HttpHandler[]]>([
    ['app', 'the key is wrong', [http.post(TOKEN, answer(401))]],
    ['customer', 'the app was removed', [http.post(TOKEN, answer(404))]],
    ['customer', 'the app was suspended', [http.post(TOKEN, answer(403))]],
    ['customer', 'the repository can’t be reached', [http.post(TOKEN, answer(422))]],
    ['github', 'GitHub can’t give a token', [http.post(TOKEN, answer(503))]],
    ['github', 'GitHub has an error', [http.get(FILES, answer(502))]],
    ['github', 'GitHub doesn’t answer', [http.get(FILES, () => HttpResponse.error())]],
    [
      'github',
      'a query meets an error of GitHub',
      [http.post(`${API}/graphql`, answer(200, { errors: [{ message: 'Something went wrong' }] }))],
    ],
    ['app', 'a query is wrong', [http.post(`${API}/graphql`, answer(200, wrongQuery))]],
    ['customer', 'the repository was deleted', [http.get(FILES, answer(404)), gone]],
    [
      'customer',
      'the repository was archived',
      [
        http.post(`${REPOSITORY}/check-runs`, answer(403)),
        http.get(REPOSITORY, answer(200, { archived: true })),
      ],
    ],
    ['app', 'GitHub refuses a request', [http.get(FILES, answer(404))]],
    [
      'github',
      'GitHub refuses a request and then has an error',
      [http.get(FILES, answer(404)), http.get(REPOSITORY, answer(500))],
    ],
    ['app', 'it can’t read the answer', [http.get(FILES, answer(200, { files: 'none' }))]],
  ])('counts as the fault of %s when %s', async (cause, _, overrides) => {
    await run(pullRequestJob, { overrides });
    expect(error.mock.calls).toEqual([
      [expect.objectContaining({ part: 'checks', outcome: 'error', cause, attempt: 1 })],
    ]);
    expect(jobs.mock.calls).toEqual([
      [{ ...pullRequestJob, failures: 1, cause }, { delaySeconds: 30 }],
    ]);
  });

  it('counts as GitHub’s fault when an action can’t be looked up', async () => {
    const head = { [WORKFLOW]: USES, [LOCKFILE]: "version: 'v0.0.3'\nworkflows: {}\n" };
    await run(pullRequestJob, { github: new FakeGitHub({ head, changed: [WORKFLOW] }) });
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: 'github',
        error: expect.stringContaining('UnansweredError'),
      }),
    );
  });

  it('counts as the app’s fault without its secrets or with a broken key', async () => {
    await run(pullRequestJob, { bindings: {} });
    await run(pullRequestJob, { bindings: { ...secrets, GITHUB_PRIVATE_KEY: 'broken' } });
    expect(error.mock.calls).toEqual([
      [expect.objectContaining({ cause: 'app' })],
      [expect.objectContaining({ cause: 'app' })],
    ]);
  });

  it('counts as limited after too many rate limits', async () => {
    const job = { ...pullRequestJob, rateLimited: 10 };
    await run(job, { overrides: [http.get(FILES, answer(429))] });
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ cause: 'limit' }));
    expect(jobs.mock.lastCall?.[0]).toMatchObject({ failures: 1, cause: 'limit' });
  });

  it('is given up after three more attempts', async () => {
    const overrides = [http.get(FILES, answer(502))];
    const delays = [];
    let job = pullRequestJob;
    for (let attempt = 1; attempt <= 4; attempt++) {
      await run(job, { overrides });
      expect(error).toHaveBeenLastCalledWith(expect.objectContaining({ attempt }));
      const [sent, options] = jobs.mock.lastCall ?? [];
      job = sent as Job;
      delays[attempt - 1] = options?.delaySeconds;
    }
    expect(jobs).toHaveBeenCalledTimes(3);
    expect(delays.slice(0, 3)).toEqual([30, 300, 1800]);
    expect(failedJobs.mock.calls).toEqual([[{ ...pullRequestJob, cause: 'github' }]]);
  });

  it('is not repeated for ever when its check can’t be ended', async () => {
    const overrides = [http.post(TOKEN, answer(404))];
    await run(
      { ...pullRequestJob, cause: 'customer', failures: 3 },
      { hasFailed: true, overrides },
    );
    expect(jobs).not.toHaveBeenCalled();
    expect(failedJobs).not.toHaveBeenCalled();
  });

  it.each([
    ['app', 'The app had an error'],
    ['github', 'GitHub did not answer'],
    ['customer', 'GitHub did not let the app use this repository'],
    ['limit', 'rate limit stopped the app'],
  ] as const)('ends its check with the cause %s', async (cause, text) => {
    const github = new FakeGitHub({});
    await run({ ...pullRequestJob, cause }, { hasFailed: true, github });
    expect(github.checkRuns[0]).toMatchObject({
      conclusion: 'failure',
      output: { title: 'The check could not finish', summary: expect.stringContaining(text) },
    });
    expect(error).not.toHaveBeenCalled();
  });

  it('is reported by the next attempt when Cloudflare stopped it', async () => {
    await run(pullRequestJob, { attempts: 2 });
    expect(error.mock.calls).toEqual([
      [expect.objectContaining({ part: 'checks', outcome: 'interrupted', cause: 'app' })],
    ]);
  });

  it('is reported and explained when Cloudflare stopped every attempt', async () => {
    const github = new FakeGitHub({});
    await run(pullRequestJob, { hasFailed: true, github });
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'interrupted', cause: 'app' }),
    );
    expect(github.checkRuns[0]?.output?.summary).toContain('The app had an error');
  });

  it('keeps what it knows about the failures when it is put off', async () => {
    const job: Job = { ...pullRequestJob, failures: 2, cause: 'github' };
    await run(job, { overrides: [http.get(FILES, answer(429))] });
    expect(jobs.mock.lastCall?.[0]).toEqual({ ...job, rateLimited: 1 });
  });

  it.each([
    [1, {}],
    [180, { cause: 'app' }],
  ])('shows as a probe that the queue took %i seconds', async (seconds, fields) => {
    await run({ isProbe: true }, { timestamp: new Date(Date.now() - seconds * 1000) });
    expect(log.mock.calls).toEqual([
      [{ part: 'checks', outcome: 'probe', ...fields, milliseconds: expect.any(Number) }],
    ]);
  });
});
