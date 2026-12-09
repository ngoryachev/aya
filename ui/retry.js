// aya console: a read that failed for lack of connection is tried again soon, and at once when the browser says it is
// back online, instead of waiting for the check once a minute. A phone on a shaky network is the case this is for.
// No DOM here beyond the default `online` subscription, so it is tested on its own.

/** Waits before the next try: 2, 4, 8 seconds, then every 15 seconds while the connection stays down. */
export const RETRY_DELAYS = [2000, 4000, 8000, 15000];

const onlineEvent = (fn) => { addEventListener('online', fn); return () => removeEventListener('online', fn); };

/**
 * `run` does the read again. Call `failed()` after a read failed for lack of connection, `ok()` after one went
 * through; `stale` says whether what is on screen is older than what the server has; `stop()` when the reader goes.
 */
export function retrier(run, { delays = RETRY_DELAYS, timers = globalThis, online = onlineEvent } = {}) {
  let attempt = 0; let timer = null; let off = null; let stale = false;
  const clear = () => { if (timer) timers.clearTimeout(timer); timer = null; if (off) { off(); off = null; } };
  const fire = () => { clear(); run(); };
  return {
    failed() { stale = true; clear(); timer = timers.setTimeout(fire, delays[Math.min(attempt, delays.length - 1)]); attempt++; off = online(fire); },
    ok() { stale = false; attempt = 0; clear(); },
    get stale() { return stale; },
    stop: clear,
  };
}
