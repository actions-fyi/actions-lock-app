/**
 * Opens real pull requests in the test repository, and checks that the test app
 * answers them correctly. The README describes it under "Live test".
 */
import { appendFile } from 'node:fs/promises';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { LOCKFILE, SCENARIOS, SHARED_COMMIT, type Scenario } from './scenarios.ts';
import { TestRepository, type CheckRun } from './test-repository.ts';

type Expected = Pick<Scenario, 'conclusion' | 'title'>;

/** Something that has to be tidied up at the end. */
type Cleanup = () => Promise<void>;

interface Test {
  readonly name: string;
  readonly run: (repository: TestRepository, cleanups: Cleanup[]) => Promise<void>;
}

interface Outcome {
  readonly name: string;
  /** What went wrong in each attempt that failed. */
  readonly problems: readonly string[];
  readonly hasPassed: boolean;
}

/** The test app, as in the address of its page on GitHub. */
const APP_SLUG = requireEnv('LIVE_TEST_APP');
const APP_LOGIN = `${APP_SLUG}[bot]`;
/** The app usually takes about 10 seconds, and a few minutes when it has to wait for its limits. */
const CHECK_TIMEOUT = 5 * 60 * 1000;
const HEAD_TIMEOUT = 60 * 1000;
const POLL_INTERVAL = 5000;
/** One failure can have a cause that passes, such as a webhook that GitHub lost. */
const ATTEMPTS = 2;
const SOURCE = requireEnv('GITHUB_REPOSITORY');
const BODY = `The live test of [${SOURCE}](${requireEnv('GITHUB_SERVER_URL')}/${SOURCE}#live-test) opened this pull request, and closes it again.`;

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`The environment variable ${name} is missing`);
  }
  return value;
}

function assert(condition: boolean, problem: string): asserts condition {
  if (!condition) {
    throw new Error(problem);
  }
}

/** Asks again until there is an answer or the time is up. */
async function poll<T>(timeout: number, ask: () => Promise<T | undefined>): Promise<T | undefined> {
  const end = Date.now() + timeout;
  for (;;) {
    const answer = await ask();
    if (answer !== undefined || Date.now() > end) {
      return answer;
    }
    await sleep(POLL_INTERVAL);
  }
}

/** Whether the check is about the pull request. The app adds a mark when it holds a result back. */
function isAbout({ external_id: id }: CheckRun, pullNumber: number): boolean {
  return id === `pull/${pullNumber}` || id === `pull/${pullNumber}:held`;
}

/**
 * Waits for the check of a commit in a pull request, and compares its result.
 *
 * @param after The ID of an earlier check that doesn't count.
 * @returns The ID of the check.
 */
async function expectCheck(
  repository: TestRepository,
  sha: string,
  pullNumber: number,
  { conclusion, title }: Expected,
  after = 0,
): Promise<number> {
  let last: CheckRun | undefined;
  const run = await poll(CHECK_TIMEOUT, async () => {
    const runs = await repository.listChecks(sha, 'all');
    last = runs.find((candidate) => candidate.id > after && isAbout(candidate, pullNumber));
    return last?.status === 'completed' ? last : undefined;
  });
  const place = `pull request #${pullNumber}, commit ${sha.slice(0, 7)}`;
  const minutes = CHECK_TIMEOUT / 60_000;
  const others = last ? [] : await repository.listOtherApps(sha);
  const hint = others.length
    ? `, but one of ${others.join(', ')}. Is LIVE_TEST_APP the name of the test app?`
    : '';
  assert(
    run !== undefined,
    last
      ? `The check didn't end within ${minutes} minutes (${place}, status ${last.status})`
      : `No check of ${APP_SLUG} appeared within ${minutes} minutes (${place})${hint}`,
  );
  assert(
    run.conclusion === conclusion && run.output.title === title,
    `Expected ${conclusion} with "${title}", but got ${run.conclusion} with "${run.output.title}" (${place})`,
  );
  return run.id;
}

/** Compares the result that GitHub shows for a commit, whatever pull request it comes from. */
async function expectShown(
  repository: TestRepository,
  sha: string,
  conclusion: string,
): Promise<void> {
  const [shown] = await repository.listChecks(sha, 'latest');
  assert(
    shown?.conclusion === conclusion,
    `GitHub shows ${shown?.conclusion} instead of ${conclusion} for commit ${sha.slice(0, 7)}`,
  );
}

async function createBranch(
  repository: TestRepository,
  cleanups: Cleanup[],
  name: string,
  sha: string,
): Promise<string> {
  const branch = await repository.createBranch(name, sha);
  cleanups.push(async () => await repository.deleteBranch(branch));
  return branch;
}

async function openPullRequest(
  repository: TestRepository,
  cleanups: Cleanup[],
  title: string,
  head: string,
  base: string,
): Promise<number> {
  const number = await repository.openPullRequest(title, head, base, BODY);
  cleanups.push(async () => await repository.setPullRequestState(number, 'closed'));
  return number;
}

/** Checks the app's commit, and that it passes in turn. */
async function expectFix(
  repository: TestRepository,
  pullNumber: number,
  checked: string,
  { entries, without }: NonNullable<Scenario['fix']>,
): Promise<void> {
  const sha = await poll(HEAD_TIMEOUT, async () => {
    const head = await repository.headOf(pullNumber);
    return head === checked ? undefined : head;
  });
  assert(sha !== undefined, `The app's commit is missing in pull request #${pullNumber}`);
  const { author, commit, files, parents } = await repository.readCommit(sha);
  const place = `commit ${sha.slice(0, 7)} in pull request #${pullNumber}`;
  assert(author?.login === APP_LOGIN, `${author?.login} wrote ${place}, not the app`);
  assert(commit.verification?.verified === true, `The signature is missing on ${place}`);
  assert(parents[0]?.sha === checked, `The parent of ${place} isn't the checked commit`);
  assert(
    files?.length === 1 && files[0]?.filename === LOCKFILE,
    `Other files than the lockfile changed in ${place}`,
  );
  const lockfile = await repository.readFile(LOCKFILE, sha);
  assert(
    entries.every((entry) => lockfile.includes(entry)) &&
      (without === undefined || !lockfile.includes(without)),
    `The lockfile isn't the expected one in ${place}`,
  );
  await expectCheck(repository, sha, pullNumber, {
    conclusion: 'success',
    title: 'The lockfile is correct',
  });
}

function toTest(scenario: Scenario, index: number): Test {
  const { name, base, head, fix } = scenario;
  return {
    name,
    async run(repository, cleanups) {
      const baseSha = await repository.commit(`${name}: before`, base);
      const headSha = await repository.commit(name, head, baseSha);
      const target = await createBranch(repository, cleanups, `${index}-base`, baseSha);
      const branch = await createBranch(repository, cleanups, `${index}-head`, headSha);
      const number = await openPullRequest(repository, cleanups, name, branch, target);
      await expectCheck(repository, headSha, number, scenario);
      if (fix) {
        await expectFix(repository, number, headSha, fix);
      } else {
        const isUnchanged = (await repository.headOf(number)) === headSha;
        assert(isUnchanged, `The app committed to pull request #${number}, but must not`);
      }
    },
  };
}

const SHARED_COMMIT_TEST: Test = {
  name: SHARED_COMMIT.name,
  async run(repository, cleanups) {
    const { name, base, olderProblem, head, failing, held, passing } = SHARED_COMMIT;
    const baseSha = await repository.commit(`${name}: before`, base);
    const problemSha = await repository.commit(`${name}: older problem`, olderProblem, baseSha);
    const headSha = await repository.commit(name, head, problemSha);
    const target = await createBranch(repository, cleanups, 'shared-base', baseSha);
    const otherTarget = await createBranch(repository, cleanups, 'shared-problem', problemSha);
    const branch = await createBranch(repository, cleanups, 'shared-head', headSha);

    const first = await openPullRequest(repository, cleanups, `${name} (1)`, branch, target);
    await expectCheck(repository, headSha, first, failing);
    const second = await openPullRequest(repository, cleanups, `${name} (2)`, branch, otherTarget);
    const heldId = await expectCheck(repository, headSha, second, held);
    await expectShown(repository, headSha, failing.conclusion);

    // Without the first pull request, nothing holds the second one back any more.
    await repository.setPullRequestState(first, 'closed');
    await repository.setPullRequestState(second, 'closed');
    await repository.setPullRequestState(second, 'open');
    await expectCheck(repository, headSha, second, passing, heldId);
    await expectShown(repository, headSha, passing.conclusion);
  },
};

async function tidyUp(cleanups: readonly Cleanup[]): Promise<void> {
  // Pull requests come after their branches, and have to be closed first.
  for (const cleanup of cleanups.toReversed()) {
    try {
      await cleanup();
    } catch (error) {
      // The next runs delete what is left.
      console.warn(`::warning::${String(error)}`);
    }
  }
}

async function runTest(repository: TestRepository, { name, run }: Test): Promise<Outcome> {
  const problems: string[] = [];
  while (problems.length < ATTEMPTS) {
    const cleanups: Cleanup[] = [];
    try {
      await run(repository, cleanups);
      console.log(`Passed: ${name}`);
      return { name, problems, hasPassed: true };
    } catch (error) {
      const problem = error instanceof Error ? error.message : String(error);
      console.log(`Failed: ${name}: ${problem}`);
      problems.push(problem);
    } finally {
      await tidyUp(cleanups);
    }
  }
  return { name, problems, hasPassed: false };
}

function describe({ name, problems, hasPassed }: Outcome): string {
  const result = hasPassed ? (problems.length ? 'Passed the second time' : 'Passed') : 'Failed';
  return [`- **${result}:** ${name}`, ...problems.map((problem) => `  - ${problem}`)].join('\n');
}

/** Shows a text on the page of the workflow run, if this runs in one. */
async function publish(report: string): Promise<void> {
  const { GITHUB_STEP_SUMMARY: summary } = process.env;
  if (summary) {
    await appendFile(summary, `${report}\n`);
  }
}

const repository = new TestRepository({
  apiUrl: process.env['GITHUB_API_URL'] ?? 'https://api.github.com',
  name: requireEnv('LIVE_TEST_REPOSITORY'),
  token: requireEnv('TEST_REPOSITORY_TOKEN'),
  appSlug: APP_SLUG,
});
await repository.deleteLeftovers();
const outcomes = await Promise.all(
  [...SCENARIOS.map(toTest), SHARED_COMMIT_TEST].map((test) => runTest(repository, test)),
);
const report = outcomes.map(describe).join('\n');
console.log(report);
await publish(report);
process.exitCode = outcomes.every(({ hasPassed }) => hasPassed) ? 0 : 1;
