import type { Route } from '../src/routes.ts';

const API = 'https://api.cloudflare.com/client/v4';
/** The most that Cloudflare lists at once. */
const PAGE_SIZE = 50;
/** How long Cloudflare may take for an answer, in milliseconds. */
const TIMEOUT = 30_000;

/** An address with one method, as Cloudflare's Web assets list it. */
interface Operation {
  readonly method: string;
  readonly host: string;
  readonly endpoint: string;
}

interface SavedOperation extends Operation {
  readonly operation_id: string;
}

interface Answer<T> {
  readonly success: boolean;
  readonly errors?: readonly { readonly code: number; readonly message: string }[];
  readonly result: T;
}

interface Changes {
  readonly added: readonly string[];
  readonly removed: readonly string[];
}

type Call = <T>(method: string, path: string, body?: unknown) => Promise<T>;

function caller(token: string): Call {
  return async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT),
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const answer = (await response.json().catch(() => undefined)) as Answer<T> | undefined;
    if (!response.ok || !answer?.success) {
      const reasons = answer?.errors?.map(({ code, message }) => `${message} (${code})`) ?? [];
      const details = [`status ${response.status}`, ...reasons].join(', ');
      throw new Error(`Cloudflare refused ${method} ${path}: ${details}`);
    }
    return answer.result;
  };
}

/** Finds the zone that a domain belongs to: `lock.example.com` can be in `example.com`. */
async function findZone(call: Call, domain: string): Promise<string> {
  const labels = domain.split('.');
  for (let start = 0; start < labels.length - 1; start++) {
    const name = labels.slice(start).join('.');
    const [zone] = await call<readonly { readonly id: string }[]>('GET', `/zones?name=${name}`);
    if (zone) {
      return zone.id;
    }
  }
  throw new Error(`The API token can’t see a zone for ${domain}`);
}

/** The zone holds the operations of other hosts too, which must stay as they are. */
async function listOperations(
  call: Call,
  path: string,
  host: string,
): Promise<readonly SavedOperation[]> {
  const operations: SavedOperation[] = [];
  for (let page = 1; ; page++) {
    const query = `host=${host}&per_page=${PAGE_SIZE}&page=${page}`;
    const found = await call<readonly SavedOperation[]>('GET', `${path}?${query}`);
    operations.push(...found.filter((operation) => operation.host === host));
    if (found.length < PAGE_SIZE) {
      return operations;
    }
  }
}

function nameOf({ method, endpoint }: Operation): string {
  return `${method} ${endpoint}`;
}

/** Makes the operations that Cloudflare has for this domain the same as the routes. */
export async function registerRoutes(
  routes: readonly Pick<Route, 'path' | 'methods'>[],
  domain: string,
  token: string,
): Promise<Changes> {
  const call = caller(token);
  const host = domain.toLowerCase();
  const path = `/zones/${await findZone(call, host)}/api_gateway/operations`;
  const saved = await listOperations(call, path, host);
  const wanted = routes.flatMap(({ path: endpoint, methods }) =>
    methods.map((method): Operation => ({ method, host, endpoint })),
  );
  const savedNames = new Set(saved.map(nameOf));
  const wantedNames = new Set(wanted.map(nameOf));
  const missing = wanted.filter((operation) => !savedNames.has(nameOf(operation)));
  const surplus = saved.filter((operation) => !wantedNames.has(nameOf(operation)));
  if (missing.length) {
    await call('POST', path, missing);
  }
  if (surplus.length) {
    await call(
      'DELETE',
      path,
      surplus.map(({ operation_id }) => ({ operation_id })),
    );
  }
  return { added: missing.map(nameOf), removed: surplus.map(nameOf) };
}
