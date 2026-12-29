import { createPrivateKey } from 'node:crypto';
import type { GitHubClient } from '@actions-fyi/actions-lock';
import { createAppAuth } from '@octokit/auth-app';
import { Octokit } from '@octokit/core';
import type { Job } from './job.ts';
import { rateLimitIn, rateLimitOf, type RateLimitError } from './rate-limit.ts';
import type { Secrets } from './secrets.ts';
import { APP_NAME, REQUEST_LIMIT } from './settings.ts';

/** Reading is all a check needs. */
const PERMISSIONS = { checks: 'write', contents: 'read', pull_requests: 'read' } as const;
/**
 * What a commit needs in addition. The GitHub App's settings limit `single_file`
 * to the lockfile. GitHub refuses it alone, as the lockfile is among the
 * workflows. Its documentation only names `contents` with `workflows`.
 */
const WRITE_PERMISSIONS = { single_file: 'write', workflows: 'write' } as const;

/** What reading another repository of the same owner needs. */
const READ_PERMISSIONS = { contents: 'read' } as const;

export type Credentials = Pick<Secrets, 'GITHUB_APP_ID' | 'GITHUB_PRIVATE_KEY'>;

type AppAuth = ReturnType<typeof createAppAuth>;

type Permissions = typeof PERMISSIONS | typeof WRITE_PERMISSIONS | typeof READ_PERMISSIONS;

/** Gets a token for the job's repository, or for another one of the same owner. */
type GetToken = (permissions: Permissions, otherName?: string) => Promise<string>;

/** A repository, and a client whose token can read its files. */
export interface RepositoryAccess {
  readonly octokit: Octokit;
  readonly repository: { readonly owner: string; readonly repo: string };
}

function createAuth({ GITHUB_APP_ID, GITHUB_PRIVATE_KEY }: Credentials): AppAuth {
  return createAppAuth({
    appId: GITHUB_APP_ID,
    // GitHub's download is in PKCS#1, but Octokit's authentication only takes PKCS#8.
    privateKey: createPrivateKey(GITHUB_PRIVATE_KEY)
      .export({ type: 'pkcs8', format: 'pem' })
      .toString(),
  });
}

/**
 * Connects as the app itself, which can manage its webhook but reach no
 * repository. The token is valid for 10 minutes.
 */
export async function connectApp(credentials: Credentials): Promise<Octokit> {
  const { token } = await createAuth(credentials)({ type: 'app' });
  return new Octokit({ auth: token, userAgent: APP_NAME });
}

/** GitHub as one job sees it: one repository, and a limited number of requests. */
export class RepositoryClient implements RepositoryAccess {
  readonly octokit: Octokit;
  readonly appId: number;
  readonly repository: { readonly owner: string; readonly repo: string };
  /** What the library asks GitHub with. */
  readonly library: GitHubClient;
  readonly #getToken: GetToken;
  #requests = 0;
  #rateLimit: RateLimitError | undefined;

  private constructor(
    token: string,
    getToken: GetToken,
    appId: number,
    { owner, name }: Job['repository'],
  ) {
    this.#getToken = getToken;
    this.appId = appId;
    this.repository = { owner, repo: name };
    this.octokit = this.#createOctokit(token);
    this.library = {
      rest: async (route, parameters) => (await this.octokit.request(route, parameters)).data,
      graphql: async (query, variables) => await this.octokit.graphql(query, variables),
    };
  }

  /** Gets a token that can reach nothing but the job's repository. */
  static async connect(job: Job, credentials: Credentials): Promise<RepositoryClient> {
    const auth = createAuth(credentials);
    const getToken: GetToken = async (permissions, otherName) => {
      try {
        const { token } = await auth({
          type: 'installation',
          installationId: job.installationId,
          ...(otherName === undefined
            ? { repositoryIds: [job.repository.id] }
            : { repositoryNames: [otherName] }),
          permissions,
        });
        return token;
      } catch (error) {
        throw rateLimitOf(error) ?? error;
      }
    };
    return new RepositoryClient(
      await getToken(PERMISSIONS),
      getToken,
      Number(credentials.GITHUB_APP_ID),
      job.repository,
    );
  }

  /**
   * Gets the token for a commit, which can't read files or write checks. GitHub
   * refuses it with the status 422 where the app lacks one of its permissions.
   */
  async connectWriter(): Promise<Octokit> {
    return this.#createOctokit(await this.#getToken(WRITE_PERMISSIONS));
  }

  /**
   * Connects to another repository of the same owner, only to read its files.
   *
   * @returns Undefined when it doesn't exist or the app isn't installed there.
   */
  async connectReader(name: string): Promise<RepositoryAccess | undefined> {
    try {
      const octokit = this.#createOctokit(await this.#getToken(READ_PERMISSIONS, name));
      return { octokit, repository: { owner: this.repository.owner, repo: name } };
    } catch (error) {
      if (error instanceof Error && 'status' in error && error.status === 422) {
        return undefined;
      }
      throw error;
    }
  }

  #createOctokit(token: string): Octokit {
    const octokit = new Octokit({ auth: token, userAgent: APP_NAME });
    octokit.hook.before('request', () => {
      // GitHub may block an app that goes on asking.
      if (this.#rateLimit) {
        throw this.#rateLimit;
      }
      this.#requests++;
      if (this.isOverLimit) {
        throw new Error('The job sent too many requests');
      }
    });
    octokit.hook.after('request', (response) => {
      this.#rateLimit ??= rateLimitIn(response);
    });
    octokit.hook.error('request', (error) => {
      this.#rateLimit ??= rateLimitOf(error);
      throw error;
    });
    return octokit;
  }

  /** The rate limit GitHub reported, after which the client sends nothing more. */
  get rateLimit(): RateLimitError | undefined {
    return this.#rateLimit;
  }

  get requests(): number {
    return this.#requests;
  }

  /** Whether requests were refused, so that no result can be trusted. */
  get isOverLimit(): boolean {
    return this.#requests > REQUEST_LIMIT;
  }
}
