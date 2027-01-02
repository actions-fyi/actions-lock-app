import { setTimeout as sleep } from 'node:timers/promises';
import type { Files } from './scenarios.ts';

export interface CheckRun {
  readonly id: number;
  readonly status: string;
  readonly conclusion: string | null;
  readonly external_id: string | null;
  readonly output: { readonly title: string | null };
  readonly app: { readonly slug?: string } | null;
}

interface Commit {
  readonly author: { readonly login: string } | null;
  readonly commit: { readonly verification?: { readonly verified: boolean } };
  readonly files?: readonly { readonly filename: string }[];
  readonly parents: readonly { readonly sha: string }[];
}

const CHECK_NAME = 'Actions Lockfile';
const ATTEMPTS = 5;
const FIRST_PAUSE = 2000;
const REQUEST_TIMEOUT = 30_000;
/** GitHub asks for a second between requests that change something. */
const WRITE_INTERVAL = 1000;
const BRANCHES = 'live-test/';
/** In milliseconds. No run takes this long, so an older branch is a leftover. */
const LEFTOVER_AGE = 2 * 60 * 60 * 1000;

/** Whether the same request may work later. GitHub reports some rate limits as 403. */
function isTemporary({ status, headers }: Response): boolean {
  return (
    status >= 500 ||
    status === 429 ||
    (status === 403 && (headers.has('retry-after') || headers.get('x-ratelimit-remaining') === '0'))
  );
}

/** The repository that the live test opens its pull requests in. */
export class TestRepository {
  readonly #url: string;
  readonly #token: string;
  readonly #appSlug: string;
  #lastWrite: Promise<unknown> = Promise.resolve();

  constructor(options: {
    readonly apiUrl: string;
    readonly name: string;
    readonly token: string;
    /** The GitHub App whose checks count. */
    readonly appSlug: string;
  }) {
    this.#url = `${options.apiUrl}/repos/${options.name}`;
    this.#token = options.token;
    this.#appSlug = options.appSlug;
  }

  async #send(method: string, path: string, body?: unknown, accept = 'json'): Promise<Response> {
    let problem = '';
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      if (attempt) {
        await sleep(FIRST_PAUSE * 2 ** (attempt - 1));
      }
      let response: Response;
      try {
        response = await fetch(`${this.#url}${path}`, {
          method,
          headers: {
            accept: `application/vnd.github.${accept}`,
            authorization: `Bearer ${this.#token}`,
            'user-agent': 'actions-lock-live-test',
            'x-github-api-version': '2022-11-28',
          },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT),
          ...(body !== undefined && { body: JSON.stringify(body) }),
        });
      } catch (error) {
        problem = String(error);
        continue;
      }
      if (response.ok) {
        return response;
      }
      problem = `${response.status} ${await response.text()}`;
      if (!isTemporary(response)) {
        break;
      }
    }
    throw new Error(`GitHub refused ${method} ${path}: ${problem}`);
  }

  async #read<T>(path: string): Promise<T> {
    return (await (await this.#send('GET', path)).json()) as T;
  }

  /** Changes something. One such request is sent at a time. */
  async #write(method: string, path: string, body?: unknown): Promise<Response> {
    const previous = this.#lastWrite;
    const current = (async () => {
      await previous;
      return await this.#send(method, path, body);
    })();
    this.#lastWrite = current.then(
      () => sleep(WRITE_INTERVAL),
      () => sleep(WRITE_INTERVAL),
    );
    return await current;
  }

  async #create<T>(path: string, body: unknown): Promise<T> {
    return (await (await this.#write('POST', path, body)).json()) as T;
  }

  /**
   * Creates a commit that holds nothing but the given files. Without a parent
   * it starts a history of its own, so nothing depends on the default branch.
   */
  async commit(message: string, files: Files, parent?: string): Promise<string> {
    const tree = await this.#create<{ readonly sha: string }>('/git/trees', {
      tree: Object.entries(files).map(([path, content]) => ({
        path,
        mode: '100644',
        type: 'blob',
        content,
      })),
    });
    const { sha } = await this.#create<{ readonly sha: string }>('/git/commits', {
      message,
      tree: tree.sha,
      parents: parent === undefined ? [] : [parent],
    });
    return sha;
  }

  /** @returns The full name of the branch, which starts with the current time. */
  async createBranch(name: string, sha: string): Promise<string> {
    const branch = `${BRANCHES}${Date.now()}-${name}`;
    await this.#create('/git/refs', { ref: `refs/heads/${branch}`, sha });
    return branch;
  }

  async deleteBranch(branch: string): Promise<void> {
    await this.#write('DELETE', `/git/refs/heads/${branch}`);
  }

  /** Deletes what an interrupted run left behind. GitHub closes the pull requests of a deleted branch. */
  async deleteLeftovers(): Promise<void> {
    const refs = await this.#read<readonly { readonly ref: string }[]>(
      `/git/matching-refs/heads/${BRANCHES}`,
    );
    for (const { ref } of refs) {
      const branch = ref.slice('refs/heads/'.length);
      const created = Number.parseInt(branch.slice(BRANCHES.length), 10);
      if (created < Date.now() - LEFTOVER_AGE) {
        await this.deleteBranch(branch);
      }
    }
  }

  async openPullRequest(title: string, head: string, base: string, body: string): Promise<number> {
    const { number } = await this.#create<{ readonly number: number }>('/pulls', {
      title,
      head,
      base,
      body,
    });
    return number;
  }

  async setPullRequestState(number: number, state: 'open' | 'closed'): Promise<void> {
    await this.#write('PATCH', `/pulls/${number}`, { state });
  }

  /** The newest commit of a pull request. */
  async headOf(number: number): Promise<string> {
    const { head } = await this.#read<{ readonly head: { readonly sha: string } }>(
      `/pulls/${number}`,
    );
    return head.sha;
  }

  async readCommit(sha: string): Promise<Commit> {
    return await this.#read(`/commits/${sha}`);
  }

  async readFile(path: string, sha: string): Promise<string> {
    return await (await this.#send('GET', `/contents/${path}?ref=${sha}`, undefined, 'raw')).text();
  }

  /**
   * The app's checks of a commit, the newest first.
   *
   * @param filter `latest` gives the one that GitHub shows and that a rule would go by.
   */
  async listChecks(sha: string, filter: 'all' | 'latest'): Promise<readonly CheckRun[]> {
    const runs = await this.#readChecks(sha, filter);
    return runs.filter(({ app }) => app?.slug === this.#appSlug).toSorted((a, b) => b.id - a.id);
  }

  /** The other apps with a check of the same name, which hint at a wrong name for the test app. */
  async listOtherApps(sha: string): Promise<readonly string[]> {
    const slugs = (await this.#readChecks(sha, 'all')).flatMap(({ app }) => app?.slug ?? []);
    return [...new Set(slugs)].filter((slug) => slug !== this.#appSlug);
  }

  async #readChecks(sha: string, filter: 'all' | 'latest'): Promise<readonly CheckRun[]> {
    const query = new URLSearchParams({
      check_name: CHECK_NAME,
      filter,
      per_page: '100',
    });
    const { check_runs: runs } = await this.#read<{ readonly check_runs: readonly CheckRun[] }>(
      `/commits/${sha}/check-runs?${query.toString()}`,
    );
    return runs;
  }
}
