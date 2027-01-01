import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { registerRoutes } from '../scripts/web-assets.ts';
import { LABELS, ROUTES } from '../src/routes.ts';
import { network } from './setup.ts';

const ZONE = 'https://api.cloudflare.com/client/v4/zones';
const OPERATIONS = `${ZONE}/zone-1/api_gateway/operations`;
const HOST = 'lock.example.com';

interface Operation {
  readonly operation_id: string;
  readonly method: string;
  readonly host: string;
  readonly endpoint: string;
  readonly labels?: readonly { readonly name: string; readonly source: string }[];
}

const ok = (result: unknown): Response =>
  HttpResponse.json({ success: true, errors: [], messages: [], result });

/** A zone whose list ignores the filter by host, so that only the script protects other hosts. */
function fakeZone(...start: readonly Operation[]): {
  readonly names: () => readonly string[];
  readonly labelsOf: (host: string, endpoint: string) => readonly string[];
} {
  let operations = [...start];
  let lastId = 0;
  network.use(
    http.get(ZONE, ({ request }) => {
      const name = new URL(request.url).searchParams.get('name');
      return ok(name === 'example.com' ? [{ id: 'zone-1' }] : []);
    }),
    http.get(OPERATIONS, ({ request }) => {
      const { searchParams } = new URL(request.url);
      const size = Number(searchParams.get('per_page'));
      const from = (Number(searchParams.get('page')) - 1) * size;
      return ok(operations.slice(from, from + size));
    }),
    http.post(OPERATIONS, async ({ request }) => {
      const added = (await request.json()) as Omit<Operation, 'operation_id'>[];
      operations.push(...added.map((one) => ({ ...one, operation_id: `new-${lastId++}` })));
      return ok(added);
    }),
    http.delete(OPERATIONS, async ({ request }) => {
      const ids = ((await request.json()) as Operation[]).map((one) => one.operation_id);
      operations = operations.filter((one) => !ids.includes(one.operation_id));
      return ok(null);
    }),
  );
  network.use(
    http.put(`${OPERATIONS}/:id/labels`, async ({ request, params }) => {
      const body = (await request.json()) as Record<'managed' | 'user', string[]>;
      const labels = (['managed', 'user'] as const).flatMap((source) =>
        body[source].map((name) => ({ name, source })),
      );
      operations = operations.map((one) =>
        one.operation_id === params['id'] ? { ...one, labels } : one,
      );
      return ok(null);
    }),
  );
  return {
    names: () => operations.map((one) => `${one.method} ${one.host}${one.endpoint}`),
    labelsOf: (host, endpoint) =>
      operations
        .filter((one) => one.host === host && one.endpoint === endpoint)
        .flatMap(({ labels = [] }) => labels.map(({ name }) => name)),
  };
}

function saved(host: string, endpoint: string): Operation {
  return { operation_id: `${host}${endpoint}`.replaceAll('/', '-'), method: 'GET', host, endpoint };
}

const expected = ROUTES.flatMap(({ path, methods }) =>
  methods.map((method) => `${method} ${path}`),
);

describe('the registration of the addresses', () => {
  it('adds what is new, removes what is gone, and leaves other hosts alone', async () => {
    const others = Array.from({ length: 60 }, (_, index) => saved('example.com', `/${index}`));
    const similar = saved(`test.${HOST}`, '/gone');
    const zone = fakeZone(...others, similar, saved(HOST, '/gone'), saved(HOST, '/version'));
    const { added, removed } = await registerRoutes(ROUTES, LABELS, HOST, 'token');
    expect(removed).toEqual(['GET /gone']);
    expect(added).toEqual(expected.filter((name) => name !== 'GET /version'));
    expect(zone.names()).toHaveLength(61 + expected.length);
    expect(zone.names()).toContain(`GET test.${HOST}/gone`);
  });

  it('changes nothing the second time', async () => {
    fakeZone();
    expect((await registerRoutes(ROUTES, LABELS, HOST, 'token')).added).toEqual(expected);
    expect(await registerRoutes(ROUTES, LABELS, HOST, 'token')).toEqual({
      added: [],
      removed: [],
      labeled: [],
    });
  });

  it('labels every address, and corrects labels without touching those about risks', async () => {
    const managed = (name: string) => ({ name, source: 'managed' });
    const webhook: Operation = {
      ...saved(HOST, '/webhook'),
      method: 'POST',
      labels: [managed('cf-risk-missing-auth'), managed('cf-log-in'), managed('cf-rss-feed')],
    };
    const right = { ...saved(HOST, '/version'), labels: LABELS.map(managed) };
    const zone = fakeZone(saved('example.com', '/other'), webhook, right);
    const { labeled } = await registerRoutes(ROUTES, LABELS, HOST, 'token');
    expect([...labeled].sort()).toEqual(expected.filter((name) => name !== 'GET /version').sort());
    expect(zone.labelsOf(HOST, '/webhook')).toEqual([...LABELS, 'cf-risk-missing-auth']);
    expect(zone.labelsOf(HOST, '/marketplace')).toEqual(LABELS);
    expect(zone.labelsOf('example.com', '/other')).toEqual([]);
  });

  it('fails when the token sees no zone of the domain', async () => {
    fakeZone();
    await expect(registerRoutes(ROUTES, LABELS, 'lock.example.org', 'token')).rejects.toThrow(
      'zone',
    );
  });

  it('fails with the reason when Cloudflare refuses', async () => {
    fakeZone();
    const errors = [{ code: 10000, message: 'Authentication error' }];
    network.use(
      http.post(OPERATIONS, () => HttpResponse.json({ success: false, errors }, { status: 403 })),
    );
    await expect(registerRoutes(ROUTES, LABELS, HOST, 'token')).rejects.toThrow(
      'Authentication error',
    );
  });
});
