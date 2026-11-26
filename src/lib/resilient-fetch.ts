// The database is across the internet, and a request now and then fails to get through. Retry
// those, but only when doing so cannot apply a change twice: reads, or requests that never left.
const TRIES = 3;
const SAFE = new Set(['GET', 'HEAD']);
/** The connection was never made, so the server cannot have seen the request. */
const NEVER_SENT = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);
const BUSY = new Set([502, 503, 504]);

export function resilientFetcher(send: typeof fetch = (...args) => fetch(...args), wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))): typeof fetch {
  return async (input, init) => {
    const safe = SAFE.has((init?.method ?? 'GET').toUpperCase());
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await send(input, init);
        if (!safe || !BUSY.has(res.status) || attempt >= TRIES) return res;
      } catch (err) {
        const code = (err as { cause?: { code?: string } }).cause?.code ?? '';
        if (init?.signal?.aborted || attempt >= TRIES || !(safe || NEVER_SENT.has(code))) throw err;
      }
      await wait(300 * attempt);
    }
  };
}
