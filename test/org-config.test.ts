import { createExecutionContext, createMessageBatch, getQueueResult } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { http, HttpResponse, type HttpHandler } from 'msw';
import { describe, expect, it } from 'vitest';
import { ConfigError } from '../src/config.ts';
import type { Subject } from '../src/filter.ts';
import worker from '../src/index.ts';
import type { Job } from '../src/job.ts';
import { orgPathOf, parseOrgConfig, settingsFor } from '../src/org-config.ts';
import { FakeGitHub, pullRequestJob, secrets, type FakeCheckRun } from './fake-github.ts';
import { catchRepeats, type Repeat } from './repeats.ts';
import { network } from './setup.ts';

const CONFIG = '.github/actions-lock.yml';
const ORG_CONFIG = '.github/actions-lock-org.yml';
const WORKFLOW = '.github/workflows/ci.yml';
const FILES = {
  [WORKFLOW]:
    'on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: make\n',
};
const REQUIRED = 'rules:\n  - settings: { required: true }\n';
const FILTERED = 'rules:\n  - match: props.tier:1,2\n    settings: { required: true }\n';
const MISSING = { conclusion: 'failure', output: { title: 'The required lockfile is missing' } };

interface Result {
  readonly run: FakeCheckRun | undefined;
  readonly isDone: boolean;
}

async function run(
  options: ConstructorParameters<typeof FakeGitHub>[0],
  job: Job = pullRequestJob,
  overrides: readonly HttpHandler[] = [],
): Promise<Result> {
  const github = new FakeGitHub({ head: FILES, main: FILES, changed: [WORKFLOW], ...options });
  network.use(...overrides, ...github.handlers);
  const batch = createMessageBatch<Job>('actions-lock-jobs', [
    { id: 'message', timestamp: new Date(), attempts: 1, body: job },
  ]);
  const limiter: RateLimit = { limit: () => Promise.resolve({ success: true }) };
  const repeats: Repeat[] = [];
  const JOBS = catchRepeats(env.JOBS, repeats);
  await worker.queue(batch, { ...env, ...secrets, JOBS, INSTALLATION_LIMIT: limiter });
  const { explicitAcks } = await getQueueResult(batch, createExecutionContext());
  expect(explicitAcks).toHaveLength(1);
  return { run: github.checkRuns[0], isDone: !repeats.length };
}

/** Whether a filter matches a repository of octo. */
function isMatch(filter: string, subject: Partial<Subject> = {}): boolean {
  const text = `rules:\n  - match: ${JSON.stringify(filter)}\n    settings: { required: true }`;
  const rules = parseOrgConfig(text, ORG_CONFIG, 'Octo');
  return settingsFor(rules, { name: 'octo/demo', ...subject }).required === true;
}

describe('the rules of an organization', () => {
  it('lie next to the config file', () => {
    expect(orgPathOf('.github/actions-lock-test.yml')).toBe('.github/actions-lock-test-org.yml');
  });

  it.each([
    ['repo:octo/*', 'demo', true],
    ['repo:octo/demo', 'Demo', true],
    ['repo:octo/demo', 'demos', false],
    ['repo:octo/demo-*', 'demo', false],
    ['repo:octo/*-app', 'my-app', true],
    ['repo:octo/a*a', 'a', false],
    ['repo:octo/a*b*c', 'a-b-b-c', true],
    ['repo:octo/a*b*c', 'a-c-b', false],
    ['repo:octo/other,octo/demo', 'demo', true],
    ['-repo:octo/demo', 'demo', false],
    ['-repo:octo/a* -repo:octo/b*', 'demo', true],
    ['-repo:octo/a* -repo:octo/b*', 'beta', false],
    ['repo:octo/de* -repo:octo/demo', 'demo', false],
  ])('match the names in %s with %s: %s', (filter, name, expected) => {
    expect(isMatch(filter, { name: `octo/${name}` })).toBe(expected);
  });

  it.each<[string, NonNullable<Subject['properties']>, boolean]>([
    ['props.setup:true', new Map([['setup', 'true']]), true],
    ['props.setup:true', new Map([['setup', 'false']]), false],
    ['props.setup:true', new Map([['setup', null]]), false],
    ['props.setup:true', new Map(), false],
    ['-props.setup:true', new Map(), true],
    ['props.team:core,infra', new Map([['team', 'infra']]), true],
    ['PROPS.Team:Core', new Map([['team', 'core']]), true],
    ['props.team:core', new Map([['team', ['docs', 'core']]]), true],
    ['-props.team:core', new Map([['team', ['docs', 'core']]]), false],
    ['props.team:"new infra",docs', new Map([['team', 'new infra']]), true],
    ['props.team:"a,b"', new Map([['team', 'a']]), false],
    ['  props.setup:true   props.team:core ', new Map([['setup', 'true']]), false],
  ])('match the properties in %s', (filter, properties, expected) => {
    expect(isMatch(filter, { properties })).toBe(expected);
  });

  it.each([
    ['visibility:private', true],
    ['visibility:public,internal', false],
    ['-visibility:public', true],
    ['fork:true', false],
    ['language:TypeScript', true],
    ['visibility:private -language:java', true],
    ['visibility:private -language:typescript', false],
  ])('match the details in %s: %s', (filter, expected) => {
    const details = { visibility: 'private', fork: false, language: 'TypeScript' };
    expect(isMatch(filter, { details })).toBe(expected);
  });

  it.each([
    '',
    ' ',
    'private',
    'visibility:',
    'visibility: private',
    'visibility:secret',
    'visibility:private,secret',
    'fork:only',
    'stars:>10',
    'archived:true',
    'fork:true OR visibility:private',
    '(fork:true)',
    'NOT fork:true',
    '--fork:true',
    'visibility:public visibility:private',
    'repo:demo',
    'repo:other/demo',
    'repo:octo/[ab]',
    'props.:true',
    'props.my.team:core',
    'props.team:"core',
    'props.team:core,',
  ])('refuse the filter %j', (filter) => {
    expect(() => isMatch(filter)).toThrow(ConfigError);
  });

  it('are limited', () => {
    const rules = (count: number) => `rules:\n${'  - settings: { mode: fix }\n'.repeat(count)}`;
    expect(parseOrgConfig(rules(100), ORG_CONFIG, 'octo')).toHaveLength(100);
    expect(() => parseOrgConfig(rules(101), ORG_CONFIG, 'octo')).toThrow('more than 100 rules');
    const long = `# ${'x'.repeat(50_000)}\n${rules(1)}`;
    expect(() => parseOrgConfig(long, ORG_CONFIG, 'octo')).toThrow('longer than 50000 characters');
  });

  it('let a later one win, one setting at a time', () => {
    const text =
      'rules:\n  - settings: { mode: report, narrow: false }\n  - settings: { mode: fix }';
    expect(settingsFor(parseOrgConfig(text, ORG_CONFIG, 'octo'), { name: 'octo/demo' })).toEqual({
      mode: 'fix',
      narrow: false,
    });
  });

  it.each([
    'rule: []',
    'rules: { settings: { mode: fix } }',
    'rules: [text]',
    'rules: [{ match: "fork:true" }]',
    'rules: [{ settings: {} }]',
    'rules: [{ settings: { mode: fixx } }]',
    'rules: [{ settings: { mood: fix } }]',
    'rules: [{ filter: {}, settings: { mode: fix } }]',
    'rules: [{ match: , settings: { mode: fix } }]',
    'rules: [{ match: { visibility: private }, settings: { mode: fix } }]',
  ])('refuse %j', (text) => {
    expect(() => parseOrgConfig(text, ORG_CONFIG, 'octo')).toThrow(ConfigError);
  });
});

describe('a job in an organization with rules', () => {
  it('follows a rule that matches', async () => {
    const organization = { [ORG_CONFIG]: FILTERED };
    expect((await run({ organization, properties: { tier: '2' } })).run).toMatchObject(MISSING);
    expect((await run({ organization, properties: { tier: '3' } })).run).toMatchObject({
      conclusion: 'neutral',
    });
  });

  it('can depend on whether it is private', async () => {
    const organization = {
      [ORG_CONFIG]: `rules:
  - settings: { required: true }
  - match: 'visibility:private props.setup:false'
    settings: { mode: off, required: false }
`,
    };
    const outcome = async (visibility: string, setup: string) =>
      (await run({ organization, visibility, properties: { setup } })).run;
    expect(await outcome('public', 'true')).toMatchObject(MISSING);
    expect(await outcome('public', 'false')).toMatchObject(MISSING);
    expect(await outcome('private', 'true')).toMatchObject(MISSING);
    expect(await outcome('private', 'false')).toBeUndefined();
  });

  it('is not affected when there are none', async () => {
    expect((await run({ organization: {} })).run).toMatchObject({ conclusion: 'neutral' });
    expect((await run({})).run).toMatchObject({ conclusion: 'neutral' });
  });

  it('puts the rules over the config file, which decides the rest', async () => {
    const off = { [ORG_CONFIG]: 'rules: [{ settings: { mode: off } }]' };
    const fix = { [ORG_CONFIG]: 'rules: [{ settings: { mode: fix } }]' };
    const main = (text: string) => ({ ...FILES, [CONFIG]: text });
    expect((await run({ organization: off, main: main('mode: fix') })).run).toBeUndefined();
    expect((await run({ organization: off, main: main('mood: fix') })).run).toBeUndefined();
    expect(
      (await run({ organization: fix, main: main('mode: off\nrequired: true') })).run,
    ).toMatchObject(MISSING);
  });

  it('can’t opt out of a required lockfile', async () => {
    const organization = { [ORG_CONFIG]: REQUIRED };
    const main = { ...FILES, [CONFIG]: 'mode: off\nonboard: false\nrequired: false' };
    const { run: result } = await run({ organization, main, canWrite: true });
    expect(result).toMatchObject(MISSING);
    expect(result?.output?.summary).not.toContain('didn’t commit');
  });

  it('fails when the rules have a mistake', async () => {
    const organization = { [ORG_CONFIG]: 'rules: [{ settings: { mood: fix } }]' };
    const { run: result } = await run({ organization });
    expect(result).toMatchObject({ output: { title: 'The config has a mistake' } });
    expect(result?.output?.summary).toContain('octo&#47;&#46;github');
    expect(result?.output?.summary).not.toContain('mood');
  });

  it('asks for properties only when it needs them, and tries again without an answer', async () => {
    const refusal = http.get('https://api.github.com/repos/octo/demo/properties/values', () =>
      HttpResponse.json({ message: 'Forbidden' }, { status: 403 }),
    );
    const personal = {
      ...pullRequestJob,
      repository: { ...pullRequestJob.repository, isPersonal: true },
    };
    const filtered = { organization: { [ORG_CONFIG]: FILTERED } };
    const all = { organization: { [ORG_CONFIG]: REQUIRED } };
    expect((await run(all, pullRequestJob, [refusal])).run).toMatchObject(MISSING);
    network.resetHandlers();
    expect((await run(filtered, personal, [refusal])).isDone).toBe(true);
    network.resetHandlers();
    expect((await run(filtered, pullRequestJob, [refusal])).isDone).toBe(false);
  });
});

describe('a pull request that changes a config file', () => {
  const orgJob = {
    ...pullRequestJob,
    repository: { ...pullRequestJob.repository, name: '.github' },
  };
  const wrong = { conclusion: 'failure', output: { title: 'The config has a mistake' } };

  it('fails for a mistake in the file', async () => {
    const changed = [CONFIG];
    const head = { [CONFIG]: 'mood: fix' };
    expect((await run({ head, changed })).run).toMatchObject(wrong);
    expect((await run({ head: { [CONFIG]: 'mode: off' }, changed })).run).toMatchObject({
      conclusion: 'success',
      output: { title: 'The config is correct' },
    });
    expect((await run({ head: {}, changed })).run).toMatchObject({ conclusion: 'success' });
  });

  it('can correct a mistake', async () => {
    const options = {
      name: '.github',
      main: { [ORG_CONFIG]: 'rules: 1' },
      head: { [ORG_CONFIG]: REQUIRED },
      changed: [ORG_CONFIG],
    };
    expect((await run(options, orgJob)).run).toMatchObject({ conclusion: 'success' });
  });

  it('fails for a mistake in a filter, but only in the repository where rules apply', async () => {
    const head = {
      [ORG_CONFIG]: 'rules: [{ match: "repo:other/demo", settings: { mode: fix } }]',
    };
    const options = { head, changed: [ORG_CONFIG] };
    expect((await run({ ...options, name: '.github' }, orgJob)).run).toMatchObject(wrong);
    expect((await run(options)).run).toMatchObject({ output: { title: 'Nothing to check' } });
  });

  it('is warned about a property that may not exist', async () => {
    const options = { name: '.github', head: { [ORG_CONFIG]: FILTERED }, changed: [ORG_CONFIG] };
    const { run: result } = await run({ ...options, properties: { teir: '1' } }, orgJob);
    expect(result).toMatchObject({
      conclusion: 'success',
      output: { title: 'The config is correct, but check the filters' },
    });
    expect(result?.output?.summary).toContain('tier');
    expect((await run({ ...options, properties: { tier: null } }, orgJob)).run).toMatchObject({
      output: { title: 'The config is correct' },
    });
  });
});
