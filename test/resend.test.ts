import { createScheduledController } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { http, HttpResponse, type HttpHandler } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import worker from '../src/index.ts';
import type { Secrets } from '../src/secrets.ts';
import { APP_ID, secrets } from './fake-github.ts';
import { network } from './setup.ts';

const DELIVERIES = 'https://api.github.com/app/hook/deliveries';
const JSON_TYPE = { 'content-type': 'application/json; charset=utf-8' };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = Date.parse('2026-12-28T12:00:00Z');

interface Attempt {
  readonly id: number;
  readonly guid: string;
  readonly delivered_at: string;
  readonly redelivery: boolean;
  readonly status: string;
  readonly status_code: number;
  readonly event: string;
  readonly action: string | null;
  readonly installation_id: number;
  readonly repository_id: number;
}

/** GitHub's list of deliveries, which grows when a webhook is sent again. */
class FakeDeliveries {
  /** The oldest first. */
  readonly attempts: Attempt[] = [];
  /** The GUIDs that were sent again, in this order. */
  readonly resent: string[] = [];
  readonly authorizations = new Set<string | null>();
  pages = 0;
  /** What the app answers when a webhook is sent again. */
  answer = 202;

  add(guid: string, at: number, status = 503, fields: Partial<Attempt> = {}): void {
    this.attempts.push({
      id: this.attempts.length + 1,
      guid,
      delivered_at: new Date(at).toISOString(),
      redelivery: false,
      status: status < 400 ? 'OK' : 'failed',
      status_code: status,
      event: 'pull_request',
      action: 'opened',
      installation_id: 7,
      repository_id: 42,
      ...fields,
    });
  }

  handlers(now: number): readonly HttpHandler[] {
    return [
      http.get(DELIVERIES, ({ request }) => {
        this.pages++;
        this.authorizations.add(request.headers.get('authorization'));
        const query = new URL(request.url).searchParams;
        const size = Number(query.get('per_page'));
        const start = Number(query.get('cursor')?.slice('v1_'.length) ?? 0);
        const newestFirst = this.attempts.toReversed();
        const next = `<${DELIVERIES}?per_page=${size}&cursor=v1_${start + size}>; rel="next"`;
        return HttpResponse.json(newestFirst.slice(start, start + size), {
          headers: start + size < newestFirst.length ? { link: next } : {},
        });
      }),
      http.post(`${DELIVERIES}/:id/attempts`, ({ params }) => {
        const attempt = this.attempts.find(({ id }) => id === Number(params['id']));
        if (!attempt) {
          return HttpResponse.json({ message: 'Not Found' }, { status: 404 });
        }
        this.resent.push(attempt.guid);
        const { guid, event, action } = attempt;
        this.add(guid, now + 1000, this.answer, { event, action, redelivery: true });
        return HttpResponse.json({}, { status: 202 });
      }),
    ];
  }
}

async function run(
  deliveries: FakeDeliveries,
  now = START,
  { overrides = [], bindings = secrets }: RunOptions = {},
): Promise<void> {
  network.use(...overrides, ...deliveries.handlers(now));
  await worker.scheduled(createScheduledController({ scheduledTime: now }), {
    ...env,
    ...bindings,
  });
  network.resetHandlers();
}

interface RunOptions {
  readonly overrides?: readonly HttpHandler[];
  readonly bindings?: Partial<Secrets>;
}

describe('the search for lost webhooks', () => {
  let log: MockInstance<typeof console.log>;
  let error: MockInstance<typeof console.error>;

  beforeEach(() => {
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it('sends a failed webhook again, once', async () => {
    const deliveries = new FakeDeliveries();
    deliveries.add('lost', START - 5 * MINUTE);
    deliveries.add('fine', START - 5 * MINUTE, 202);
    await run(deliveries);
    await run(deliveries, START + 5 * MINUTE);
    await run(deliveries, START + 2 * DAY);
    expect(deliveries.resent).toEqual(['lost']);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'resend', delivery: 'lost', status: 503, failures: 1 }),
    );
    // The failure shows once, although the webhook arrived the next time.
    expect(error.mock.calls).toEqual([
      [{ part: 'events', outcome: 'undelivered', cause: 'app', count: 1, statuses: [503] }],
    ]);
  });

  it('signs in as the app itself', async () => {
    const deliveries = new FakeDeliveries();
    await run(deliveries);
    const [authorization] = [...deliveries.authorizations];
    const [, payload = ''] = /^bearer [\w-]+\.([\w-]+)\.[\w-]+$/.exec(authorization ?? '') ?? [];
    expect(JSON.parse(atob(payload))).toMatchObject({ iss: String(APP_ID) });
  });

  it('sends a webhook again whose ID is too high for a number', async () => {
    const id = '9007199254740993';
    const deliveries = new FakeDeliveries();
    deliveries.add('lost', START - 5 * MINUTE);
    const list = JSON.stringify(deliveries.attempts).replace('"id":1,', `"id":${id},`);
    const asked = vi.fn();
    await run(deliveries, START, {
      overrides: [
        http.get(DELIVERIES, () => new HttpResponse(list, { headers: JSON_TYPE })),
        http.post(`${DELIVERIES}/:id/attempts`, ({ params }) => {
          asked(params['id']);
          return HttpResponse.json({}, { status: 202 });
        }),
      ],
    });
    expect(asked.mock.calls).toEqual([[id]]);
  });

  it('treats an attempt without an answer as failed', async () => {
    const deliveries = new FakeDeliveries();
    deliveries.add('timeout', START - 5 * MINUTE, 0);
    await run(deliveries);
    expect(deliveries.resent).toEqual(['timeout']);
  });

  it('leaves a webhook alone that may still be on its way', async () => {
    const deliveries = new FakeDeliveries();
    deliveries.add('fresh', START - 30_000);
    await run(deliveries);
    expect(deliveries.resent).toEqual([]);
  });

  it.each([
    ['pull_request', 'synchronize', true],
    ['pull_request', 'edited', true],
    ['pull_request', 'closed', false],
    ['push', null, true],
    ['check_run', 'rerequested', true],
    ['check_run', 'completed', false],
    ['check_suite', 'requested', false],
  ])('knows whether the app needs %s %s', async (event, action, isNeeded) => {
    const deliveries = new FakeDeliveries();
    deliveries.add('lost', START - 5 * MINUTE, 503, { event, action });
    await run(deliveries);
    expect(deliveries.resent).toEqual(isNeeded ? ['lost'] : []);
  });

  it('gives up after five times, and says so once', async () => {
    const deliveries = new FakeDeliveries();
    deliveries.answer = 500;
    deliveries.add('broken', START - 5 * MINUTE);
    const times: number[] = [];
    for (let now = START; now < START + 4 * DAY; now += 5 * MINUTE) {
      const before = deliveries.resent.length;
      await run(deliveries, now);
      if (deliveries.resent.length > before) {
        times.push((now - START) / HOUR);
      }
    }
    expect(times).toEqual(
      [0, 35 / 60, 2 + 40 / 60, 10 + 45 / 60, 34 + 50 / 60].map((hours) => expect.closeTo(hours)),
    );
    const outcomes = error.mock.calls.map(([line]) => (line as { outcome: string }).outcome);
    expect(outcomes.filter((outcome) => outcome === 'undelivered')).toHaveLength(6);
    expect(outcomes.filter((outcome) => outcome === 'abandoned')).toHaveLength(1);
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({
        part: 'events',
        outcome: 'abandoned',
        cause: 'app',
        delivery: 'broken',
        failures: 6,
      }),
    );
  });

  it('catches up after an outage, a limited number at a time and the newest first', async () => {
    const deliveries = new FakeDeliveries();
    for (let index = 0; index < 150; index++) {
      deliveries.add(`lost-${index}`, START - DAY + index * MINUTE);
    }
    await run(deliveries);
    expect(deliveries.resent).toHaveLength(60);
    expect(deliveries.resent[0]).toBe('lost-149');
    expect(log).toHaveBeenLastCalledWith(
      expect.objectContaining({ outcome: 'resent', resent: 60, left: 90, cause: 'app' }),
    );
    await run(deliveries, START + 10 * MINUTE);
    await run(deliveries, START + 20 * MINUTE);
    await run(deliveries, START + 30 * MINUTE);
    expect(deliveries.resent).toHaveLength(150);
    expect(new Set(deliveries.resent).size).toBe(150);
  });

  it('reads no further back than GitHub can send again', async () => {
    const deliveries = new FakeDeliveries();
    for (let index = 0; index < 300; index++) {
      deliveries.add(`old-${index}`, START - 4 * DAY);
    }
    deliveries.add('lost', START - 2 * DAY);
    await run(deliveries);
    expect(deliveries.resent).toEqual(['lost']);
    expect(deliveries.pages).toBe(1);
  });

  it('stops in a very long list, and skips webhooks whose first attempt it did not see', async () => {
    const deliveries = new FakeDeliveries();
    deliveries.add('out of reach', START - 3 * HOUR);
    deliveries.add('cut', START - 3 * HOUR);
    deliveries.add('cut', START - 2 * HOUR, 503, { redelivery: true });
    deliveries.add('lost', START - 2 * HOUR);
    for (let index = 0; index < 4998; index++) {
      deliveries.add(`fine-${index}`, START - HOUR, 200);
    }
    await run(deliveries);
    expect(deliveries.resent).toEqual(['lost']);
    expect(deliveries.pages).toBe(50);
    expect(log).toHaveBeenLastCalledWith(expect.objectContaining({ listed: 5000, isCut: true }));
  });

  it('goes on after a refusal, but not after a rate limit', async () => {
    const refuse = (status: number, headers = {}): HttpHandler =>
      http.post(`${DELIVERIES}/3/attempts`, () =>
        HttpResponse.json({ message: 'No' }, { status, headers }),
      );
    for (const [handler, expected, cause] of [
      [refuse(422), ['second', 'first'], 'github'],
      [refuse(403, { 'retry-after': '60' }), [], 'limit'],
    ] as const) {
      const deliveries = new FakeDeliveries();
      ['first', 'second', 'third'].forEach((guid) => deliveries.add(guid, START - 5 * MINUTE));
      await run(deliveries, START, { overrides: [handler] });
      expect(deliveries.resent).toEqual(expected);
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'error', cause, delivery: 'third' }),
      );
    }
  });

  it('does nothing until the secrets are set', async () => {
    const deliveries = new FakeDeliveries();
    await run(deliveries, START, { bindings: {} });
    expect(deliveries.pages).toBe(0);
    expect(error.mock.calls).toEqual([
      [expect.objectContaining({ part: 'events', outcome: 'search-failed', cause: 'app' })],
    ]);
  });

  it.each([
    ['a wrong key', 401, {}, 'app'],
    ['an outage of GitHub', 502, {}, 'github'],
    ['a rate limit', 429, {}, 'limit'],
  ])('says whose fault it is when it fails for %s', async (_, status, headers, cause) => {
    const refusal = http.get(DELIVERIES, () =>
      HttpResponse.json({ message: 'No' }, { status, headers }),
    );
    await run(new FakeDeliveries(), START, { overrides: [refusal] });
    expect(error.mock.calls).toEqual([
      [expect.objectContaining({ part: 'events', outcome: 'search-failed', cause })],
    ]);
  });

  it('doesn’t count a webhook that may still be on its way as failed, until the next run', async () => {
    const deliveries = new FakeDeliveries();
    deliveries.add('unneeded', START - 30_000, 503, { event: 'check_suite' });
    await run(deliveries);
    expect(error).not.toHaveBeenCalled();
    await run(deliveries, START + 5 * MINUTE);
    expect(error).toHaveBeenCalledOnce();
  });
});
