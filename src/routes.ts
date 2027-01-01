import type { Secrets } from './secrets.ts';
import { answerStatus } from './status.ts';
import { receiveOrder, receiveWebhook } from './webhook.ts';

export type AppEnv = Env & Partial<Secrets>;

export interface Route {
  readonly path: string;
  readonly methods: readonly ('GET' | 'HEAD' | 'POST')[];
  readonly answer: (request: Request, env: AppEnv) => Response | Promise<Response>;
}

const READ = ['GET', 'HEAD'] as const;

/**
 * Every address of the app. The Worker answers no other one, and
 * scripts/register-addresses.ts registers these on Cloudflare, so there is no second list.
 */
export const ROUTES: readonly Route[] = [
  { path: '/webhook', methods: ['POST'], answer: receiveWebhook },
  // Has a secret of its own, because it's set up in the Marketplace listing, not in the GitHub App.
  { path: '/marketplace', methods: ['POST'], answer: receiveOrder },
  // Names the version that answers, for the live test.
  {
    path: '/version',
    methods: READ,
    answer: (_, { VERSION }) =>
      new Response(VERSION.id, { headers: { 'cache-control': 'no-store' } }),
  },
  {
    path: '/status/events',
    methods: READ,
    answer: (request, env) => answerStatus(request, 'events', env),
  },
  {
    path: '/status/checks',
    methods: READ,
    answer: (request, env) => answerStatus(request, 'checks', env),
  },
];

/**
 * The labels of every address in Cloudflare's Web assets. They are for programs, and Bot Fight
 * Mode would challenge those, GitHub's webhooks included, without `cf-rss-feed`.
 */
export const LABELS: readonly string[] = ['cf-api-endpoint', 'cf-rss-feed'];

export async function answer(request: Request, env: AppEnv): Promise<Response> {
  const { pathname, search } = new URL(request.url);
  // No address of the app: a website on the same domain can take over "/", but a Cloudflare
  // route for that path matches no query string, so links like /?ref=x end up here.
  if (pathname === '/' && search !== '') {
    return new Response(null, { status: 302, headers: { location: '/' } });
  }
  const route = ROUTES.find(({ path }) => path === pathname);
  if (!route) {
    return new Response('Not found', { status: 404 });
  }
  return route.methods.some((method) => method === request.method)
    ? await route.answer(request, env)
    : new Response('Method not allowed', {
        status: 405,
        headers: { allow: route.methods.join(', ') },
      });
}
