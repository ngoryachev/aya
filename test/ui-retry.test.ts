import { describe, expect, it } from 'vitest';
// the console's own module: plain JS served as is
import { RETRY_DELAYS, retrier } from '../ui/retry.js';

/** Timers and the browser's `online` event under the test's hand. */
function world() {
  let now = 0; const due: { at: number; fn: () => void; id: number }[] = []; let n = 0;
  const timers = {
    setTimeout: (fn: () => void, ms: number) => { const id = ++n; due.push({ at: now + ms, fn, id }); return id; },
    clearTimeout: (id: number) => { const i = due.findIndex((x) => x.id === id); if (i >= 0) due.splice(i, 1); },
  };
  const onlineFns = new Set<() => void>();
  const online = (fn: () => void) => { onlineFns.add(fn); return () => onlineFns.delete(fn); };
  const advance = (ms: number) => { now += ms; for (const t of due.filter((x) => x.at <= now)) { timers.clearTimeout(t.id); t.fn(); } };
  const backOnline = () => { for (const f of [...onlineFns]) f(); };
  return { timers, online, advance, backOnline, pending: () => due.length, listeners: () => onlineFns.size };
}

describe('a read lost to the network', () => {
  it('is tried again within seconds, not at the next minute check', () => {
    const w = world(); let reads = 0;
    const r = retrier(() => { reads++; }, { timers: w.timers as never, online: w.online });
    r.failed();
    expect(r.stale).toBe(true);
    w.advance(RETRY_DELAYS[0]! - 1); expect(reads).toBe(0);
    w.advance(1); expect(reads).toBe(1);
    // still no connection: the next try waits longer, up to 15 s, and keeps coming
    r.failed(); w.advance(RETRY_DELAYS[1]!); expect(reads).toBe(2);
    r.failed(); w.advance(RETRY_DELAYS[2]!); expect(reads).toBe(3);
    r.failed(); w.advance(15_000); expect(reads).toBe(4);
    r.failed(); w.advance(15_000); expect(reads).toBe(5);
    expect(Math.max(...RETRY_DELAYS)).toBeLessThan(60_000);
  });

  it('is read again at once when the browser is back online, once', () => {
    const w = world(); let reads = 0;
    const r = retrier(() => { reads++; }, { timers: w.timers as never, online: w.online });
    r.failed();
    w.backOnline();
    expect(reads).toBe(1);
    expect(w.pending()).toBe(0); expect(w.listeners()).toBe(0);   // the timer of the same try is dropped
    r.ok();
    expect(r.stale).toBe(false);
    w.advance(60_000); w.backOnline(); expect(reads).toBe(1);   // after a read that went through nothing waits
  });

  it('starts the delays over after a read went through, and leaves nothing behind when stopped', () => {
    const w = world(); let reads = 0;
    const r = retrier(() => { reads++; }, { timers: w.timers as never, online: w.online });
    r.failed(); w.advance(RETRY_DELAYS[0]!); r.failed(); w.advance(RETRY_DELAYS[1]!); r.ok();
    r.failed(); w.advance(RETRY_DELAYS[0]!); expect(reads).toBe(3);
    r.failed(); r.stop();
    expect(w.pending()).toBe(0); expect(w.listeners()).toBe(0);
    w.advance(60_000); expect(reads).toBe(3);
  });
});
