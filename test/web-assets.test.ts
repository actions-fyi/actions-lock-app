import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { registerRoutes } from '../scripts/web-assets.ts';
import { ROUTES } from '../src/routes.ts';
import { network } from './setup.ts';

const ZONE = 'https://api.cloudflare.com/client/v4/zones';
const OPERATIONS = `${ZONE}/zone-1/api_gateway/operations`;
const HOST = 'lock.example.com';

interface Operation {
  readonly operation_id: string;
  readonly method: string;
  readonly host: string;
  readonly endpoint: string;
}

const ok = (result: unknown): Response =>
  HttpResponse.json({ success: true, errors: [], messages: [], result });

/** A zone whose list ignores the filter by host, so that only the script protects other hosts. */
function fakeZone(...start: readonly Operation[]): { readonly names: () => readonly string[] } {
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
  return { names: () => operations.map((one) => `${one.method} ${one.host}${one.endpoint}`) };
}

function saved(host: string, endpoint: string): Operation {
  return { operation_id: `${host}${endpoint}`, method: 'GET', host, endpoint };
}

const expected = ROUTES.flatMap(({ path, methods }) =>
  methods.map((method) => `${method} ${path}`),
);

describe('the registration of the addresses', () => {
  it('adds what is new, removes what is gone, and leaves other hosts alone', async () => {
    const others = Array.from({ length: 60 }, (_, index) => saved('example.com', `/${index}`));
    const similar = saved(`test.${HOST}`, '/gone');
    const zone = fakeZone(...others, similar, saved(HOST, '/gone'), saved(HOST, '/version'));
    const { added, removed } = await registerRoutes(ROUTES, HOST, 'token');
    expect(removed).toEqual(['GET /gone']);
    expect(added).toEqual(expected.filter((name) => name !== 'GET /version'));
    expect(zone.names()).toHaveLength(61 + expected.length);
    expect(zone.names()).toContain(`GET test.${HOST}/gone`);
  });

  it('changes nothing the second time', async () => {
    fakeZone();
    expect((await registerRoutes(ROUTES, HOST, 'token')).added).toEqual(expected);
    expect(await registerRoutes(ROUTES, HOST, 'token')).toEqual({ added: [], removed: [] });
  });

  it('fails when the token sees no zone of the domain', async () => {
    fakeZone();
    await expect(registerRoutes(ROUTES, 'lock.example.org', 'token')).rejects.toThrow('zone');
  });

  it('fails with the reason when Cloudflare refuses', async () => {
    fakeZone();
    const errors = [{ code: 10000, message: 'Authentication error' }];
    network.use(
      http.post(OPERATIONS, () => HttpResponse.json({ success: false, errors }, { status: 403 })),
    );
    await expect(registerRoutes(ROUTES, HOST, 'token')).rejects.toThrow('Authentication error');
  });
});
