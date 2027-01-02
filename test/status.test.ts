import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index.ts';

interface Entry {
  readonly part: string | null;
  readonly outcome: string;
  readonly cause: string | null;
}

const searched: Entry = { part: 'events', outcome: 'resent', cause: null };
const probed: Entry = { part: 'checks', outcome: 'probe', cause: null };
const WELL = [searched, probed];

let host = 0;

describe('the status', () => {
  const query = vi.fn<AnalyticsSQLBinding['query']>();

  // The cache outlives a test, so each has an address of its own.
  beforeEach(() => {
    host++;
  });
  afterEach(() => {
    query.mockReset();
    vi.restoreAllMocks();
  });

  function answerWith(entries: readonly Entry[]): void {
    query.mockResolvedValue({
      data: [...entries] as never[],
      rows: entries.length,
      statistics: { elapsed_ms: 1, rows_read: 1, bytes_read: 1 },
    });
  }

  async function ask(path: string, method = 'GET'): Promise<readonly [number, string]> {
    const request = new Request<unknown, IncomingRequestCfProperties>(
      `https://status-${host}.example.com/status/${path}`,
      { method },
    );
    const response = await worker.fetch(request, {
      ...env,
      LOGS: { query } as AnalyticsSQLBinding,
    });
    return [response.status, (await response.text()).trim()];
  }

  it.each<[string, string, readonly Entry[], number, string]>([
    ['events', 'all is well', WELL, 200, 'Events arrive'],
    ['checks', 'all is well', WELL, 200, 'Checks run'],
    ['events', 'no search ran', [probed], 503, 'overdue'],
    ['checks', 'no search ran', [probed], 200, 'Checks run'],
    ['checks', 'no probe came through the queue', [searched], 503, 'delayed'],
    ['events', 'no probe came through the queue', [searched], 200, 'Events arrive'],
    ['checks', 'a probe had to wait', [...WELL, { ...probed, cause: 'app' }], 503, 'delayed'],
    [
      'events',
      'a webhook failed',
      [...WELL, { part: 'events', outcome: 'undelivered', cause: 'app' }],
      503,
      'did not arrive',
    ],
    [
      'events',
      'too many webhooks got lost',
      [probed, { ...searched, cause: 'app' }],
      503,
      'did not arrive',
    ],
    [
      'events',
      'a search failed before one that worked',
      [...WELL, { part: 'events', outcome: 'search-failed', cause: 'app' }],
      503,
      'search for lost events failed',
    ],
    [
      'events',
      'only GitHub made the search fail',
      [probed, { part: 'events', outcome: 'search-failed', cause: 'github' }],
      200,
      'Events arrive',
    ],
    [
      'checks',
      'a job failed in the app',
      [...WELL, { part: 'checks', outcome: 'error', cause: 'app' }],
      503,
      'error in the app',
    ],
  ])('of %s is right when %s', async (path, _, entries, status, reason) => {
    answerWith(entries);
    expect(await ask(path)).toEqual([status, expect.stringContaining(reason)]);
  });

  it('only asks for the lines of this Worker, for a little longer than five minutes', async () => {
    answerWith(WELL);
    await ask('events');
    const [{ params, query: sql } = { query: '' }] = query.mock.calls[0] ?? [];
    const { since, worker: name } = params as Record<string, string>;
    expect(name).toBe('actions-lock-app');
    expect(sql).toContain('scriptName = $worker');
    expect(Date.now() - Date.parse(since ?? '')).toBeGreaterThan(6 * 60_000);
  });

  it('is kept for a while, whatever the query string', async () => {
    answerWith([probed]);
    const first = await ask('events');
    answerWith(WELL);
    expect(await ask('events?again')).toEqual(first);
    expect(query).toHaveBeenCalledOnce();
    expect(await ask('checks')).toEqual([200, 'Checks run']);
  });

  it('is unknown when the logs can’t be read, after trying again', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    query.mockRejectedValue(Object.assign(new Error('Busy'), { retryable: true }));
    expect(await ask('checks')).toEqual([503, expect.stringContaining('unknown')]);
    expect(query).toHaveBeenCalledTimes(3);
    expect(error).toHaveBeenCalledOnce();
  });

  it('is unknown when the logs take too long', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(scheduler, 'wait').mockResolvedValue(undefined);
    query.mockReturnValue(new Promise(() => {}));
    expect(await ask('events')).toEqual([503, expect.stringContaining('unknown')]);
  });

  it('is not reported by an app that can’t read its logs', async () => {
    const { LOGS: _, ...rest } = env;
    const url = `https://status-${host}.example.com/status/checks`;
    const request = new Request<unknown, IncomingRequestCfProperties>(url);
    const response = await worker.fetch(request, rest);
    expect([response.status, await response.text()]).toEqual([
      503,
      expect.stringContaining('doesn’t report a status'),
    ]);
  });

  it('answers only questions', async () => {
    answerWith(WELL);
    expect((await ask('events', 'POST'))[0]).toBe(405);
    expect(await ask('events', 'HEAD')).toEqual([200, '']);
    expect((await ask('other'))[0]).toBe(404);
  });
});
