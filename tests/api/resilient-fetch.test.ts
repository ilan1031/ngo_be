import { describe, expect, it } from 'vitest';
import { resilientFetcher } from '../../src/lib/resilient-fetch.js';

const noWait = async () => {};
const fail = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: { code } });

/** Answers each call with the next item: a status to return, or an error to throw. */
function script(...steps: (number | Error)[]) {
  let calls = 0;
  const send = (async () => {
    const step = steps[Math.min(calls++, steps.length - 1)];
    if (step instanceof Error) throw step;
    return new Response('ok', { status: step });
  }) as unknown as typeof fetch;
  return { fetch: resilientFetcher(send, noWait), calls: () => calls };
}

describe('resilient database requests', () => {
  it('retries a read that failed on the way', async () => {
    const s = script(fail('ECONNRESET'), 503, 200);
    expect((await s.fetch('http://db/x')).status).toBe(200);
    expect(s.calls()).toBe(3);
  });

  it('gives up after three tries', async () => {
    const s = script(fail('ECONNRESET'));
    await expect(s.fetch('http://db/x')).rejects.toThrow('fetch failed');
    expect(s.calls()).toBe(3);
  });

  it('does not repeat a write that may already have arrived', async () => {
    const dropped = script(fail('ECONNRESET'), 200);
    await expect(dropped.fetch('http://db/x', { method: 'POST' })).rejects.toThrow();
    expect(dropped.calls()).toBe(1);
    const busy = script(503, 200);
    expect((await busy.fetch('http://db/x', { method: 'DELETE' })).status).toBe(503);
    expect(busy.calls()).toBe(1);
  });

  it('repeats a write that never left', async () => {
    const s = script(fail('UND_ERR_CONNECT_TIMEOUT'), 201);
    expect((await s.fetch('http://db/x', { method: 'POST' })).status).toBe(201);
    expect(s.calls()).toBe(2);
  });
});
