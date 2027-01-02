import { LOCKFILE_PATH } from '@actions-fyi/actions-lock';
import type { RepositoryClient } from './github.ts';
import type { Job } from './job.ts';

export interface FixCommit {
  readonly sha: string;
  readonly html_url?: string;
}

/**
 * Why there is no commit, as the end of a sentence. It goes to the logs too, so
 * it holds nothing from the repository.
 */
type Refusal = string;

const HEADLINE = 'ci: update the actions lockfile';

function toBase64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

/** The permissions that would allow the refused request, as GitHub names them. */
function neededPermissions(error: object): string | undefined {
  const { response } = error as {
    readonly response?: { readonly headers?: Readonly<Record<string, string | undefined>> };
  };
  return response?.headers?.['x-accepted-github-permissions'];
}

/**
 * GitHub's answer when it doesn't allow a request. Undefined for errors that a
 * later attempt may not see again.
 */
function refusalOf(error: unknown): Refusal | undefined {
  if (!(error instanceof Error && 'status' in error)) {
    return undefined;
  }
  const { status, message } = error;
  if (typeof status !== 'number' || status < 400 || status >= 500) {
    return undefined;
  }
  const needed = neededPermissions(error);
  return `GitHub refused it with ${status}: ${message}${needed ? ` (needs ${needed})` : ''}`;
}

/** Where the fix goes: the pull request's branch, in the repository that holds it. */
interface Target {
  readonly owner: string;
  readonly repo: string;
  readonly branch: string;
}

/**
 * Whether the pull request's author may push to the repository. Anyone who can
 * read a repository can open a pull request between two of its branches, and
 * must not get a commit on one of them that way.
 *
 * Another app can only open a pull request where the owner installed it.
 */
async function canAuthorWrite(
  { octokit, repository }: RepositoryClient,
  user: { readonly login: string; readonly type: string },
): Promise<boolean> {
  if (user.type === 'Bot') {
    return true;
  }
  try {
    const { data } = await octokit.request(
      'GET /repos/{owner}/{repo}/collaborators/{username}/permission',
      { ...repository, username: user.login },
    );
    return data.permission === 'admin' || data.permission === 'write';
  } catch (error) {
    if (error instanceof Error && 'status' in error && error.status === 404) {
      return false;
    }
    throw error;
  }
}

/** The branch the fix belongs on. A refusal when the app must not commit to it. */
async function findTarget(client: RepositoryClient, job: Job): Promise<Target | Refusal> {
  const { octokit, repository } = client;
  const { headSha, pullNumber } = job;
  if (pullNumber === undefined) {
    return 'not a pull request';
  }
  const { data: pull } = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
    ...repository,
    pull_number: pullNumber,
  });
  const { head } = pull;
  if (pull.state !== 'open') {
    return 'the pull request is closed';
  }
  if (!head.repo) {
    return 'the pull request comes from a fork that is gone';
  }
  const isFork = head.repo.id !== job.repository.id;
  if (isFork && !pull.maintainer_can_modify) {
    return 'the pull request comes from a fork that does not allow edits by maintainers';
  }
  if (!isFork && head.ref === head.repo.default_branch) {
    return 'the pull request comes from the default branch';
  }
  if (head.sha !== headSha) {
    return 'the branch has a newer commit, which gets its own check';
  }
  // The owner of a fork agreed to edits. In the repository itself, only someone who could push
  // to the branch anyway gets a commit on it.
  if (!isFork && !(await canAuthorWrite(client, pull.user))) {
    return 'the author of the pull request has no write access to the repository';
  }
  // Another tool, or the app itself, just wrote the lockfile. Two tools that
  // disagree would otherwise overwrite each other's commits forever.
  const { data: commit } = await octokit.request('GET /repos/{owner}/{repo}/commits/{ref}', {
    ...repository,
    ref: headSha,
  });
  return commit.files?.length === 1 && commit.files[0]?.filename === LOCKFILE_PATH
    ? 'the last commit already updated the lockfile, and doing it again could go on forever'
    : { owner: head.repo.owner.login, repo: head.repo.name, branch: head.ref };
}

/**
 * Commits a corrected lockfile to the branch of the job's pull request, which is
 * in a fork when its owner allowed edits by maintainers. It can write no other
 * file, because its path is fixed here.
 *
 * GitHub takes the commit only while the lockfile on the branch is the one that
 * was checked. If something else was pushed in the meantime, that push gets its
 * own check, which sees both.
 */
export async function commitLockfile(
  client: RepositoryClient,
  job: Job,
  lockfile: string,
): Promise<FixCommit | Refusal> {
  try {
    const target = await findTarget(client, job);
    if (typeof target === 'string') {
      return target;
    }
    const writer = await client.connectWriter();
    const { data: current } = await client.octokit.request(
      'GET /repos/{owner}/{repo}/contents/{path}',
      { ...client.repository, path: LOCKFILE_PATH, ref: job.headSha },
    );
    if (Array.isArray(current)) {
      return 'the lockfile is a directory';
    }
    const { data } = await writer.request('PUT /repos/{owner}/{repo}/contents/{path}', {
      ...target,
      path: LOCKFILE_PATH,
      sha: current.sha,
      message: `${HEADLINE}\n\nIt now matches the actions that the workflows use.`,
      content: toBase64(lockfile),
    });
    const { sha, html_url: url } = data.commit;
    return sha ? { sha, ...(url && { html_url: url }) } : 'GitHub named no commit';
  } catch (error) {
    const refusal = refusalOf(error);
    if (refusal === undefined) {
      throw error;
    }
    return refusal;
  }
}
