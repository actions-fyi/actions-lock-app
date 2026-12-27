import { createPrivateKey } from 'node:crypto';
import type { GitHubClient } from '@actions-fyi/actions-lock';
import { createAppAuth } from '@octokit/auth-app';
import { Octokit } from '@octokit/core';
import type { Job } from './job.ts';
import type { Secrets } from './secrets.ts';
import { APP_NAME, REQUEST_LIMIT } from './settings.ts';

/** Reading is all a job needs until the app commits fixes. */
const PERMISSIONS = { checks: 'write', contents: 'read', pull_requests: 'read' } as const;

type Credentials = Pick<Secrets, 'GITHUB_APP_ID' | 'GITHUB_PRIVATE_KEY'>;

/** GitHub as one job sees it: one repository, and a limited number of requests. */
export class RepositoryClient {
  readonly octokit: Octokit;
  readonly appId: number;
  readonly repository: { readonly owner: string; readonly repo: string };
  /** What the library asks GitHub with. */
  readonly library: GitHubClient;
  #requests = 0;

  private constructor(token: string, appId: number, { owner, name }: Job['repository']) {
    this.appId = appId;
    this.repository = { owner, repo: name };
    this.octokit = new Octokit({ auth: token, userAgent: APP_NAME });
    this.octokit.hook.before('request', () => {
      this.#requests++;
      if (this.isOverLimit) {
        throw new Error('The job sent too many requests');
      }
    });
    this.library = {
      rest: async (route, parameters) => (await this.octokit.request(route, parameters)).data,
      graphql: async (query, variables) => await this.octokit.graphql(query, variables),
    };
  }

  /** Gets a token that can reach nothing but the job's repository. */
  static async connect(job: Job, credentials: Credentials): Promise<RepositoryClient> {
    const auth = createAppAuth({
      appId: credentials.GITHUB_APP_ID,
      // GitHub's download is in PKCS#1, but Octokit's authentication only takes PKCS#8.
      privateKey: createPrivateKey(credentials.GITHUB_PRIVATE_KEY)
        .export({ type: 'pkcs8', format: 'pem' })
        .toString(),
    });
    const { token } = await auth({
      type: 'installation',
      installationId: job.installationId,
      repositoryIds: [job.repository.id],
      permissions: PERMISSIONS,
    });
    return new RepositoryClient(token, Number(credentials.GITHUB_APP_ID), job.repository);
  }

  get requests(): number {
    return this.#requests;
  }

  /** Whether requests were refused, so that no result can be trusted. */
  get isOverLimit(): boolean {
    return this.#requests > REQUEST_LIMIT;
  }
}
