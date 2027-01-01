import { createPrivateKey } from 'node:crypto';
import type { GitHubClient } from '@actions-fyi/actions-lock';
import { createAppAuth } from '@octokit/auth-app';
import { Octokit } from '@octokit/core';
import {
  causeOfOwnRequest,
  causeWithoutToken,
  FailedJobError,
  isOutage,
  isRefusal,
  statusOf,
  UnansweredError,
  type Cause,
} from './cause.ts';
import type { Job } from './job.ts';
import { rateLimitIn, rateLimitOf, RateLimitError } from './rate-limit.ts';
import type { Secrets } from './secrets.ts';
import { ANSWER_TIMEOUT, APP_NAME, REQUEST_LIMIT } from './settings.ts';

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

/** GitHub's answers about a repository that the app can't reach any more. 451 is for a legal takedown. */
const UNREACHABLE: readonly (number | undefined)[] = [401, 403, 404, 451];

/** Without a limit, a job would wait for GitHub until Cloudflare stops it, and could not say why. */
const fetchInTime: typeof fetch = (input, init) =>
  fetch(input, { ...init, signal: AbortSignal.timeout(ANSWER_TIMEOUT) });

function createClient(token?: string): Octokit {
  return new Octokit({
    ...(token !== undefined && { auth: token }),
    userAgent: APP_NAME,
    request: { fetch: fetchInTime },
  });
}

function createAuth({ GITHUB_APP_ID, GITHUB_PRIVATE_KEY }: Credentials): AppAuth {
  return createAppAuth({
    appId: GITHUB_APP_ID,
    // GitHub's download is in PKCS#1, but Octokit's authentication only takes PKCS#8.
    privateKey: createPrivateKey(GITHUB_PRIVATE_KEY)
      .export({ type: 'pkcs8', format: 'pem' })
      .toString(),
    request: createClient().request,
  });
}

/**
 * Connects as the app itself, which can manage its webhook but reach no
 * repository. The token is valid for 10 minutes.
 */
export async function connectApp(credentials: Credentials): Promise<Octokit> {
  const { token } = await createAuth(credentials)({ type: 'app' });
  return createClient(token);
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
  #hadOutage = false;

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

  /**
   * Gets a token that can reach nothing but the job's repository.
   *
   * @throws {RateLimitError} when GitHub reported a rate limit.
   * @throws {FailedJobError} when there is no token for another reason.
   */
  static async connect(job: Job, credentials: Credentials): Promise<RepositoryClient> {
    let auth: AppAuth;
    try {
      auth = createAuth(credentials);
    } catch (error) {
      throw new FailedJobError('app', error);
    }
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
    let token: string;
    try {
      token = await getToken(PERMISSIONS);
    } catch (error) {
      throw error instanceof RateLimitError
        ? error
        : new FailedJobError(causeWithoutToken(error), error);
    }
    return new RepositoryClient(token, getToken, Number(credentials.GITHUB_APP_ID), job.repository);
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
    const octokit = createClient(token);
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
      this.#hadOutage ||= isOutage(error);
      throw error;
    });
    return octokit;
  }

  /**
   * Finds out why a job failed after GitHub gave it a token.
   *
   * What GitHub refuses can be the customer's doing, such as a repository that
   * was deleted in the meantime, or a mistake in the app. So it asks GitHub
   * whether the app can still use the repository at all.
   */
  async causeOf(error: unknown): Promise<Cause> {
    if (isOutage(error) || (error instanceof UnansweredError && this.#hadOutage)) {
      return 'github';
    }
    if (!isRefusal(error)) {
      return 'app';
    }
    try {
      const { data } = await this.octokit.request('GET /repos/{owner}/{repo}', this.repository);
      return data.archived || data.disabled ? 'customer' : 'app';
    } catch (refusal) {
      const cause = causeOfOwnRequest(refusal);
      return cause === 'app' && UNREACHABLE.includes(statusOf(refusal)) ? 'customer' : cause;
    }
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
