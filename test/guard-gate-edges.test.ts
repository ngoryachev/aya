import { afterEach, describe, expect, it, vi } from 'vitest';
import { gateFixture } from './guard-fixture.js';
import { act } from '../src/approvals.js';

/** Edge cases of the table-mode gate that the main suite does not walk through. Fictional commands and hosts only. */

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const STOP = /^Команда отправлена владельцу на одобрение, карточка №(gk_[a-z0-9]+)\./;
const series = (f: ReturnType<typeof gateFixture>) => f.reports().filter((e) => (e.payload as any).guardSeries);

describe('table-mode gate: edges', () => {
  it('a turn aborted while the model is awaited: the command is still decided by what is written, not left pending', async () => {
    const f = gateFixture();
    f.classes.set('demo-tool frob', 'unknown');
    let release!: (v: 'repo.read') => void;
    f.opinion.model = { model: 'stub-model', classify: () => new Promise((r) => { release = r as never; }) };
    const ac = new AbortController();
    const hook = (await import('../src/guard/hook.js')).guardHook(f.ctx({ modelTimeoutMs: 60_000 }));
    const p = hook({ hook_event_name: 'PreToolUse', session_id: 's', transcript_path: '/tmp/x', cwd: '/opt/demo/wc', tool_name: 'Bash', tool_input: { command: 'demo-tool frob' }, tool_use_id: 'toolu_abort' } as never, undefined, { signal: ac.signal });
    await new Promise((r) => setTimeout(r, 10));
    ac.abort();
    const out: any = await p;
    // unknown by the parser is level 1: stopped, and the row is decided
    expect(f.denied(out)).toMatch(STOP);
    expect(f.lastParser().decision).toBe('ask_owner');
    release?.('repo.read');
  });

  it('two hooks with one once grant at the same time: exactly one passes', async () => {
    const f = gateFixture();
    await f.run('sync-cache --all');
    f.team.guardCards.press(f.cards()[0]!.id, 'once');
    const [a, b] = await Promise.all([f.run('sync-cache --all'), f.run('sync-cache --all')]);
    const passed = [a, b].filter((o) => !f.denied(o));
    expect(passed).toHaveLength(1);
    const decisions = f.parserRows().slice(-2).map((r) => r.decision).sort();
    expect(decisions).toEqual(['ask_owner', 'passed_once']);
  });

  it('a rejection is not an approval: the series goes on through it', async () => {
    const f = gateFixture();
    await f.run('sync-cache --a');
    f.team.guardCards.press(f.cards()[0]!.id, 'reject', 'нет');
    f.later(1000);
    await f.run('sync-cache --b');
    expect(series(f)).toHaveLength(0);
    await f.run('sync-cache --c');
    expect(series(f)).toHaveLength(1);
  });

  it('the same command stopped three times (one reused card) is a series too, reported once', async () => {
    const f = gateFixture();
    for (let i = 0; i < 4; i++) await f.run('sync-cache --same');
    expect(f.cards()).toHaveLength(1);
    expect(f.cards()[0]!.stops).toBe(4);
    expect(series(f)).toHaveLength(1);
  });

  it('For this task is refused on the server once the task closed after the card was opened', async () => {
    const f = gateFixture();
    await f.run('sync-cache --all');
    const card = f.cards()[0]!;
    expect(f.team.guardCards.options(card).task).toBe(true);
    f.team.setTaskStatus(f.task.id, 'cancelled', { kind: 'owner', id: 'owner' } as never);
    expect(() => f.team.guardCards.press(card.id, 'task')).toThrow(expect.objectContaining({ status: 400 }));
    expect(f.cards()[0]!.status).toBe('open');
  });

  it.each(['done', 'cancelled', 'obsolete'] as const)('a task grant stops covering once the task is %s', async (status) => {
    const f = gateFixture();
    await f.run('sync-cache --a');
    f.team.guardCards.press(f.cards()[0]!.id, 'task');
    expect(f.denied(await f.run('sync-cache --b'))).toBeNull();
    expect(f.lastParser().decision).toBe('passed_task');
    f.team.setTaskStatus(f.task.id, status, { kind: 'owner', id: 'owner' } as never);
    expect(f.db.all<any>('guard_grants', "kind = 'task'")[0]!.revokedAt).toBeTruthy();
    expect(f.denied(await f.run('sync-cache --c'))).toMatch(STOP);
  });

  it('Telegram: a press on a card that offers no "task" is refused and the card stays open', async () => {
    const f = gateFixture();
    await f.run('sync-cache --all', { taskId: null });
    const card = f.cards()[0]!;
    const r = await act(f.team, `gt:${card.id}`);
    expect(r.line).toBeNull();
    expect(f.cards()[0]!.status).toBe('open');
    expect(f.db.all('guard_grants')).toHaveLength(0);
  });

  it('Telegram: ga for an irreversible class offers no confirmation; a forged gA is refused on the server', async () => {
    const f = gateFixture();
    f.classes.set('drop-branch old', 'repo.delete');
    await f.run('drop-branch old');
    const card = f.cards()[0]!;
    const ask = await act(f.team, `ga:${card.id}`);
    expect(ask.card).toBeUndefined();
    const forged = await act(f.team, `gA:${card.id}`);
    expect(forged.line).toBeNull();
    expect(f.cards()[0]!.status).toBe('open');
    expect(f.db.query('SELECT allow_always FROM guard_classes WHERE klass = ?', 'repo.delete').map((r: any) => r.allow_always)).not.toContain(1);
  });

  it('the wake prompt after Once never carries the raw secret', async () => {
    const f = gateFixture();
    await f.run('push-cache --token demo-secret-value-123 demo.example.test');
    f.team.guardCards.press(f.cards()[0]!.id, 'once');
    const w = f.wakes('guard_card').at(-1)!;
    const text = f.runtime.wakePrompt(w);
    expect(text).toContain('карточка №');
    expect(text).not.toContain('demo-secret-value-123');
  });

  it('digest: a second tick the same day does nothing, and nothing before the set time', async () => {
    const f = gateFixture();
    await f.run('sync-cache --a');
    f.team.guardDigest.setAt('19:00');
    const local = (h: number, m = 0) => new Date(2026, 11, 23, h, m);
    expect(f.team.guardDigest.tick(local(18, 59))).toBe(0);
    expect(f.team.guardDigest.tick(local(19, 0))).toBe(1);
    expect(f.team.guardDigest.tick(local(23, 0))).toBe(0);
  });
});
