import { http, HttpResponse, type HttpHandler } from 'msw';
import type { Job } from '../src/job.ts';
import type { Secrets } from '../src/secrets.ts';

const API = 'https://api.github.com';
const HEAD_SHA = 'a'.repeat(40);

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
  /** The paths the pull request changes. */
  readonly changed?: readonly string[];
}

/** A key as GitHub's converted ones look. */
async function createPrivateKey(): Promise<string> {
  const { privateKey } = (await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const der = new Uint8Array((await crypto.subtle.exportKey('pkcs8', privateKey)) as ArrayBuffer);
  const base64 = btoa(String.fromCharCode(...der));
  return `-----BEGIN PRIVATE KEY-----\n${base64}\n-----END PRIVATE KEY-----`;
}

export const secrets: Secrets = {
  GITHUB_APP_ID: String(APP_ID),
  GITHUB_PRIVATE_KEY: await createPrivateKey(),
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
  readonly #options: FakeOptions;

  constructor(options: FakeOptions) {
    this.#options = options;
  }

  #object(expression: string): unknown {
    const [revision, path = ''] = expression.split(':');
    const files = (revision === 'HEAD' ? this.#options.main : this.#options.head) ?? {};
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
    const repository = `${API}/repos/octo/demo`;
    return [
      http.post(`${API}/app/installations/7/access_tokens`, async ({ request }) => {
        this.tokenRequests.push(await request.json());
        const expires = new Date(Date.now() + 3_600_000).toISOString();
        return HttpResponse.json(
          {
            token: 'token',
            expires_at: expires,
            permissions: {},
            repository_selection: 'selected',
          },
          { status: 201 },
        );
      }),
      http.post(`${API}/graphql`, async ({ request }) => {
        const { variables } = (await request.json()) as {
          readonly variables: { readonly expression?: string };
        };
        // Only the app's own questions are answered, not those about actions.
        return variables.expression === undefined
          ? new HttpResponse(null, { status: 502 })
          : HttpResponse.json({
              data: { repository: { object: this.#object(variables.expression) } },
            });
      }),
      http.get(`${repository}/pulls/5/files`, ({ request }) => {
        const query = new URL(request.url).searchParams;
        const size = Number(query.get('per_page'));
        const start = (Number(query.get('page')) - 1) * size;
        const changed = this.#options.changed ?? [];
        return HttpResponse.json(
          changed.slice(start, start + size).map((filename) => ({ filename })),
        );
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
    ];
  }
}
