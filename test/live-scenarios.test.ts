import { createExecutionContext, createMessageBatch, getQueueResult } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import {
  LOCKFILE,
  PROPERTIES,
  SCENARIOS,
  SHARED_COMMIT,
  type Files,
} from '../live-test/scenarios.ts';
import worker from '../src/index.ts';
import type { Job } from '../src/job.ts';
import type { FakeActions } from './fake-actions.ts';
import { FakeGitHub, pullRequestJob, secrets } from './fake-github.ts';
import { network } from './setup.ts';

/** The tags that the scenarios use, as they are on GitHub. */
const ACTIONS: FakeActions = {
  'actions/checkout': { 'v7.0.1': ['3d3c42e5aac5ba805825da76410c181273ba90b1'] },
  'actions/setup-node': {
    'v7.2.0': [
      '8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce',
      '949feb2413d6458794dcd2491c4babbbce0c15c1',
    ],
    v7: ['8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce'],
  },
};

/** The made-up GitHub gives every action the same IDs. */
function withFakeIds(text: string): string {
  return text.replaceAll(/owner_id: \d+/g, 'owner_id: 1').replaceAll(/repo_id: \d+/g, 'repo_id: 2');
}

function prepare(files: Files): Files {
  return Object.fromEntries(Object.entries(files).map(([path, text]) => [path, withFakeIds(text)]));
}

async function check(base: Files, head: Files): Promise<FakeGitHub> {
  const paths = Object.keys({ ...base, ...head });
  const changed = paths.filter((path) => base[path] !== head[path]);
  const github = new FakeGitHub({
    base: prepare(base),
    head: prepare(head),
    changed,
    lastCommit: changed,
    canWrite: true,
    properties: PROPERTIES,
    actions: ACTIONS,
  });
  network.use(...github.handlers);
  const batch = createMessageBatch<Job>('actions-lock-jobs', [
    { id: 'message', timestamp: new Date(), attempts: 1, body: pullRequestJob },
  ]);
  const limiter: RateLimit = { limit: () => Promise.resolve({ success: true }) };
  await worker.queue(batch, {
    ...env,
    ...secrets,
    INSTALLATION_LIMIT: limiter,
    PROPERTY_PREFIX: 'actions-lock-test' as typeof env.PROPERTY_PREFIX,
  });
  expect((await getQueueResult(batch, createExecutionContext())).explicitAcks).toHaveLength(1);
  return github;
}

/**
 * The live test only runs in the merge queue. This keeps what it expects in
 * step with the app before that.
 */
describe('a scenario of the live test', () => {
  it.each(SCENARIOS)('$name', async ({ base, head, conclusion, title, fix }) => {
    const { checkRuns, commits } = await check(base, head);
    expect(checkRuns).toMatchObject([{ conclusion, output: { title } }]);
    expect(commits).toHaveLength(fix ? 1 : 0);
    if (fix) {
      const lockfile = Buffer.from(commits[0]?.['content'] ?? '', 'base64').toString();
      for (const entry of fix.entries) {
        expect(lockfile).toContain(withFakeIds(entry));
      }
      expect(lockfile).not.toContain(fix.without ?? 'nothing');
      expect((await check(base, { ...head, [LOCKFILE]: lockfile })).checkRuns).toMatchObject([
        { conclusion: 'success' },
      ]);
    }
  });

  it(SHARED_COMMIT.name, async () => {
    const { base, olderProblem, head, failing, passing } = SHARED_COMMIT;
    const first = await check(base, head);
    expect(first.commits).toHaveLength(0);
    expect(first.checkRuns).toMatchObject([
      { conclusion: failing.conclusion, output: { title: failing.title } },
    ]);
    expect((await check(olderProblem, head)).checkRuns).toMatchObject([
      { conclusion: passing.conclusion, output: { title: passing.title } },
    ]);
  });
});
