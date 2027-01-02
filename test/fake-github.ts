import { generateKeyPairSync } from 'node:crypto';
import { http, HttpResponse, type HttpHandler } from 'msw';
import type { Job } from '../src/job.ts';
import type { Secrets } from '../src/secrets.ts';
import { actionHandlers, answerQuery, type FakeActions } from './fake-actions.ts';

const API = 'https://api.github.com';
const HEAD_SHA = 'a'.repeat(40);
const BASE_SHA = 'd'.repeat(40);
const WRITE_TOKEN = 'write-token';
const LOCKFILE_URL = '/contents/.github%2Fworkflows%2Factions.lock';

export const APP_ID = 123;

export interface FakeCheckRun {
  readonly id: number;
  readonly status: string;
  readonly external_id: string;
  readonly head_sha: string;
  readonly conclusion?: string;
  readonly output?: {
    readonly title: string;
    readonly summary: string;
    readonly text?: string;
    readonly annotations: readonly Record<string, unknown>[];
  };
}

type Files = Readonly<Record<string, string>>;

interface FakeOptions {
  /** The files of the checked commit. */
  readonly head?: Files;
  /** The files of the default branch. */
  readonly main?: Files;
  /** The files of the commit that the pull request branched off. `main` when absent. */
  readonly base?: Files;
  /** The paths the pull request changes. */
  readonly changed?: readonly string[];
  /** Its name. */
  readonly name?: string;
  /** The files of the organization's `.github` repository. The app can't reach it when absent. */
  readonly organization?: Files;
  /** Whether it is public or private. */
  readonly visibility?: string;
  /** The values of the custom properties. */
  readonly properties?: Readonly<Record<string, string | readonly string[] | null>>;
  /** Whether the app may write the lockfile. */
  readonly canWrite?: boolean;
  /** What differs from an open pull request of the same repository. */
  readonly pull?: Readonly<Record<string, unknown>>;
  /** What differs in its head. */
  readonly pullHead?: Readonly<Record<string, unknown>>;
  /** What the author of the pull request may do in the repository. Missing for write access, null for an unknown user. */
  readonly authorPermission?: string | null;
  /** The files that the checked commit itself changes. */
  readonly lastCommit?: readonly string[];
  /** The actions that exist. Questions about actions fail when absent. */
  readonly actions?: FakeActions;
  /** The status GitHub refuses the commit with. */
  readonly writeStatus?: number;
}

/** A key in the format that GitHub lets people download. */
function createKey(): string {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
}

export const secrets: Secrets = {
  GITHUB_APP_ID: String(APP_ID),
  GITHUB_PRIVATE_KEY: createKey(),
  GITHUB_WEBHOOK_SECRET: 'webhook secret',
};

export const pullRequestJob: Job = {
  installationId: 7,
  repository: { id: 42, owner: 'octo', name: 'demo' },
  headSha: HEAD_SHA,
  pullNumber: 5,
};

/** One made-up repository. Nothing else exists on this GitHub. */
export class FakeGitHub {
  readonly checkRuns: FakeCheckRun[] = [];
  /** What the app asked for with each token. */
  readonly tokenRequests: unknown[] = [];
  /** The commits the app made. */
  readonly commits: Readonly<Record<string, string>>[] = [];
  /** How often the app asked what the author may do. */
  permissionLookups = 0;
  readonly #options: FakeOptions;

  constructor(options: FakeOptions) {
    this.#options = options;
  }

  #object(expression: string, name: string): unknown {
    const [revision, path = ''] = expression.split(':');
    const { main, base = main, head, organization, name: ownName = 'demo' } = this.#options;
    const files =
      name !== ownName
        ? (organization ?? {})
        : ((revision === 'HEAD' ? main : revision === BASE_SHA ? base : head) ?? {});
    const text = files[path];
    if (text !== undefined) {
      return { text, isTruncated: false };
    }
    const entries = Object.entries(files)
      .filter(([name]) => name.startsWith(`${path}/`))
      .map(([name, content]) => ({
        name: name.slice(path.length + 1),
        type: 'blob',
        object: { text: content, isTruncated: false },
      }));
    return entries.length ? { entries } : null;
  }

  get handlers(): readonly HttpHandler[] {
    const repository = `${API}/repos/octo/${this.#options.name ?? 'demo'}`;
    return [
      http.post(`${API}/app/installations/7/access_tokens`, async ({ request }) => {
        const body = (await request.json()) as {
          readonly permissions: Readonly<Record<string, string>>;
          readonly repositories?: readonly string[];
        };
        this.tokenRequests.push(body);
        if (body.repositories && !this.#options.organization) {
          return HttpResponse.json(
            {
              message:
                'There is at least one repository that does not exist or is not accessible to the parent installation.',
            },
            { status: 422 },
          );
        }
        if (body.permissions['single_file'] && !this.#options.canWrite) {
          return HttpResponse.json(
            { message: 'The permissions requested are not granted to this installation.' },
            { status: 422 },
          );
        }
        const expires = new Date(Date.now() + 3_600_000).toISOString();
        return HttpResponse.json(
          {
            token: body.permissions['single_file'] ? WRITE_TOKEN : 'token',
            expires_at: expires,
            permissions: {},
            repository_selection: 'selected',
          },
          { status: 201 },
        );
      }),
      http.post(`${API}/graphql`, async ({ request }) => {
        const { variables } = (await request.json()) as {
          readonly variables: Readonly<Record<string, string>>;
        };
        const { expression } = variables;
        const { actions } = this.#options;
        if (expression === undefined && !actions) {
          return new HttpResponse(null, { status: 502 });
        }
        return HttpResponse.json({
          data:
            expression === undefined
              ? answerQuery(actions ?? {}, variables)
              : { repository: { object: this.#object(expression, variables['repo'] ?? '') } },
        });
      }),
      http.get(repository, () =>
        HttpResponse.json({
          visibility: this.#options.visibility ?? 'public',
          fork: false,
          language: null,
        }),
      ),
      http.get(`${repository}/properties/values`, () =>
        HttpResponse.json(
          Object.entries(this.#options.properties ?? {}).map(([name, value]) => ({
            property_name: name,
            value,
          })),
        ),
      ),
      http.get(`${repository}/pulls/5/files`, ({ request }) => {
        const query = new URL(request.url).searchParams;
        const size = Number(query.get('per_page'));
        const start = (Number(query.get('page')) - 1) * size;
        const changed = this.#options.changed ?? [];
        return HttpResponse.json(
          changed.slice(start, start + size).map((filename) => ({ filename })),
        );
      }),
      http.get(`${repository}/pulls/5`, () =>
        HttpResponse.json({
          state: 'open',
          head: {
            sha: HEAD_SHA,
            ref: 'feature',
            repo: { id: 42, default_branch: 'main', name: 'demo', owner: { login: 'octo' } },
            ...this.#options.pullHead,
          },
          base: { sha: 'e'.repeat(40) },
          user: { login: 'author', type: 'User' },
          maintainer_can_modify: false,
          ...this.#options.pull,
        }),
      ),
      http.get(`${repository}/compare/:basehead`, ({ params }) => {
        const [base = '', head] = String(params['basehead']).split('...');
        const files = (this.#options.changed ?? []).slice(0, 300).map((filename) => ({ filename }));
        return ['main', 'e'.repeat(40)].includes(base) && head === HEAD_SHA
          ? HttpResponse.json({ merge_base_commit: { sha: BASE_SHA }, files })
          : HttpResponse.json({ message: 'Not Found' }, { status: 404 });
      }),
      http.get(`${repository}/commits/${HEAD_SHA}`, () =>
        HttpResponse.json({
          sha: HEAD_SHA,
          files: (this.#options.lastCommit ?? ['src/index.ts']).map((filename) => ({ filename })),
        }),
      ),
      http.get(`${repository}/collaborators/author/permission`, () => {
        const { authorPermission = 'write' } = this.#options;
        this.permissionLookups++;
        return authorPermission === null
          ? HttpResponse.json({ message: 'Not Found' }, { status: 404 })
          : HttpResponse.json({ permission: authorPermission });
      }),
      http.get(`${repository}${LOCKFILE_URL}`, () => HttpResponse.json({ sha: 'blob' })),
      http.put(`${API}/repos/:owner/:repo${LOCKFILE_URL}`, async ({ request, params }) => {
        const { writeStatus } = this.#options;
        if (writeStatus || request.headers.get('authorization') !== `token ${WRITE_TOKEN}`) {
          return HttpResponse.json(
            { message: 'Refused' },
            {
              status: writeStatus ?? 403,
              headers: { 'x-accepted-github-permissions': 'contents=write' },
            },
          );
        }
        this.commits.push({
          ...((await request.json()) as Record<string, string>),
          repository: `${String(params['owner'])}/${String(params['repo'])}`,
        });
        const sha = 'b'.repeat(40);
        return HttpResponse.json({
          commit: { sha, html_url: `https://github.com/octo/demo/commit/${sha}` },
        });
      }),
      http.get(`${repository}/commits/${HEAD_SHA}/check-runs`, () =>
        HttpResponse.json({ total_count: this.checkRuns.length, check_runs: this.checkRuns }),
      ),
      http.post(`${repository}/check-runs`, async ({ request }) => {
        const run = { ...((await request.json()) as FakeCheckRun), id: this.checkRuns.length + 1 };
        this.checkRuns.push(run);
        return HttpResponse.json(run, { status: 201 });
      }),
      http.patch(`${repository}/check-runs/:id`, async ({ request, params }) => {
        const index = Number(params['id']) - 1;
        const run = { ...this.checkRuns[index], ...((await request.json()) as FakeCheckRun) };
        this.checkRuns[index] = run;
        return HttpResponse.json(run);
      }),
      ...actionHandlers(this.#options.actions ?? {}),
    ];
  }
}
