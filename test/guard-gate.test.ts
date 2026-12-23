import { afterEach, describe, expect, it, vi } from 'vitest';
import { gateFixture } from './guard-fixture.js';
import { CLASSES, isIrreversible, type ClassId } from '../src/guard/axes.js';
import { callHash, decide, grantCovers, noGrants, type DecideCtx, type Grant } from '../src/guard/decide.js';
import { grantKindsFor, ONCE_TTL_MS, type GrantRow } from '../src/guard/grants.js';
import { cardOptions } from '../src/guard/cards.js';
import { newId, now } from '../src/db.js';
import { OWNER } from '../src/team.js';
import type { Wakeup } from '../src/types.js';

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const STOP = /^Команда отправлена владельцу на одобрение, карточка №(gk_[a-z0-9]+)\. Заверши ход: тебя разбудят после решения\./;

describe('the guard in table mode: a level-1 command is stopped and goes to the owner', () => {
  it('stops before it runs: a card and a deny naming it; the parser row goes pending → ask_owner once', async () => {
    const f = gateFixture();
    const out = await f.run('sync-cache --all demo.example.test && echo demo-secret-value-123', { description: 'синхронизирую кэш, токен demo-secret-value-123' });
    const reason = f.denied(out);
    expect(reason).toMatch(STOP);
    expect(out.hookSpecificOutput.hookEventName).toBe('PreToolUse');
    const [card, ...more] = f.cards();
    expect(more).toHaveLength(0);
    expect(reason).toContain(card!.id);
    const row = f.lastParser();
    expect(row).toMatchObject({ decision: 'ask_owner', mode: 'table', class: 'repo.write.bulk', level: 1 });
    // a second decision on the same row changes nothing
    expect(f.team.guardTable.setDecision(row.id, 'run')).toBe(false);
    expect(f.lastParser().decision).toBe('ask_owner');
    // the card: masked, from the log alone, with who and where
    expect(card).toMatchObject({
      checkId: row.id, agentId: f.dev.id, role: 'developer', projectId: f.p.id, taskId: f.task.id, repo: 'app', status: 'open', stops: 1,
      command: 'sync-cache --all demo.example.test && echo ***', description: 'синхронизирую кэш, токен ***', class: 'repo.write.bulk', parserClass: 'repo.write.bulk', modelClass: null, classBy: 'parser',
    });
    expect(card!.commandHash).toBe(callHash({ kind: 'shell', command: 'sync-cache --all demo.example.test && echo demo-secret-value-123' }, ['demo-secret-value-123']));
    expect(JSON.stringify(f.db.all('guard_cards'))).not.toContain('demo-secret-value-123');
    expect(f.team.events({ projectId: f.p.id }).some((e) => e.type === 'guard.card_opened' && (e.payload as any).cardId === card!.id)).toBe(true);
  });

  it('the same command stopped again while its card is open: the same card, one stop more', async () => {
    const f = gateFixture();
    await f.run('sync-cache --all'); await f.run('sync-cache --all');
    expect(f.cards()).toHaveLength(1);
    expect(f.cards()[0]!.stops).toBe(2);
  });

  it('level 2 runs with the review mark (run_review), level 3 runs (run)', async () => {
    const f = gateFixture();
    f.classes.set('publish-branch feat', 'repo.write'); f.classes.set('fetch-remote', 'repo.read');
    expect(await f.run('publish-branch feat')).toEqual({ continue: true });
    expect(f.lastParser()).toMatchObject({ decision: 'run_review', level: 2 });
    expect(await f.run('fetch-remote')).toEqual({ continue: true });
    expect(f.lastParser()).toMatchObject({ decision: 'run', level: 3 });
    expect(f.cards()).toHaveLength(0);
  });

  it('level 2 with a grant of the agent still runs as run_review, not passed_*', async () => {
    const f = gateFixture();
    f.classes.set('publish-branch feat', 'repo.write');
    await f.run('sync-cache --all');
    f.team.guardCards.press(f.cards()[0]!.id, 'task');
    // the class at 2 now, a task grant for repo.write too
    f.db.insert('guard_grants', { id: newId('gg'), cardId: f.cards()[0]!.id, kind: 'task', agentId: f.dev.id, projectId: f.p.id, taskId: f.task.id, class: 'repo.write', commandHash: null, createdAt: now(), expiresAt: null });
    expect(await f.run('publish-branch feat')).toEqual({ continue: true });
    expect(f.lastParser().decision).toBe('run_review');
  });
});

describe('Once', () => {
  it('lets exactly this line of this agent through once; another line and a second run are stopped', async () => {
    const f = gateFixture();
    await f.run('sync-cache --all');
    const card = f.cards()[0]!;
    const after = f.team.guardCards.press(card.id, 'once');
    expect(after.status).toBe('once');
    const [g] = f.db.all<GrantRow>('guard_grants');
    expect(g).toMatchObject({ kind: 'once', agentId: f.dev.id, commandHash: card.commandHash, usedAt: null });
    expect(Date.parse(g!.expiresAt!) - Date.parse(g!.createdAt)).toBe(ONCE_TTL_MS);
    // the agent is woken: approved, repeat the command
    const w = f.wakes('guard_card').at(-1)!;
    expect(f.runtime.wakePrompt(w)).toMatch(/Владелец одобрил команду \(карточка №gk_\w+\)\. Повтори её ровно так же/);
    expect(await f.run('sync-cache --all --force')).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    expect(await f.run('sync-cache --all')).toEqual({ continue: true });
    const passed = f.lastParser();
    expect(passed.decision).toBe('passed_once');
    expect(f.db.get<GrantRow>('guard_grants', g!.id)).toMatchObject({ usedCheckId: passed.id });
    expect(f.denied(await f.run('sync-cache --all'))).toMatch(STOP);
    expect(f.lastParser().decision).toBe('ask_owner');
  });

  it('another agent does not get it', async () => {
    const f = gateFixture();
    await f.run('sync-cache --all');
    f.team.guardCards.press(f.cards()[0]!.id, 'once');
    const other = f.team.agentsByRole(f.p.id, 'developer')[1]!;
    expect(f.denied(await f.run('sync-cache --all', { agentId: other.id }))).toMatch(STOP);
  });

  it('expires after 24 hours', async () => {
    const f = gateFixture();
    await f.run('sync-cache --all');
    f.team.guardCards.press(f.cards()[0]!.id, 'once');
    f.later(ONCE_TTL_MS + 1);
    expect(f.denied(await f.run('sync-cache --all'))).toMatch(STOP);
  });

  it('a grant taken by somebody else meanwhile (consume false) is no grant: ask_owner and a card', async () => {
    const f = gateFixture();
    await f.run('sync-cache --all');
    f.team.guardCards.press(f.cards()[0]!.id, 'once');
    vi.spyOn(f.team.guardGrants, 'consume').mockReturnValue(false);
    expect(f.denied(await f.run('sync-cache --all'))).toMatch(STOP);
    expect(f.lastParser().decision).toBe('ask_owner');
    expect(f.cards().filter((c) => c.status === 'open')).toHaveLength(1);
  });

  it('a once grant of another hash does not pass', async () => {
    const f = gateFixture();
    await f.run('sync-cache --all');
    f.db.insert('guard_grants', { id: newId('gg'), cardId: f.cards()[0]!.id, kind: 'once', agentId: f.dev.id, projectId: f.p.id, taskId: null, class: 'repo.write.bulk', commandHash: 'f'.repeat(64), createdAt: now(), expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    expect(f.denied(await f.run('sync-cache --all'))).toMatch(STOP);
    expect(f.lastParser().decision).toBe('ask_owner');
  });
});

describe('For this task', () => {
  it('covers this class of this agent on the task, and nothing else', async () => {
    const f = gateFixture();
    await f.run('sync-cache --all');
    f.team.guardCards.press(f.cards()[0]!.id, 'task');
    expect(f.runtime.wakePrompt(f.wakes('guard_card').at(-1)!)).toContain(`до закрытия задачи ${f.task.id}`);
    expect(await f.run('sync-cache --other')).toEqual({ continue: true });
    expect(f.lastParser().decision).toBe('passed_task');
    expect(await f.run('sync-cache --all')).toEqual({ continue: true });
    // another class, another task, no task: stopped
    f.classes.set('restart-service demo', 'prod.change');
    expect(f.denied(await f.run('restart-service demo'))).toMatch(STOP);
    const other = f.team.createTask({ projectId: f.p.id, title: 'Другая', assigneeId: f.dev.id }, OWNER);
    expect(f.denied(await f.run('sync-cache --third', { taskId: other.id }))).toMatch(STOP);
    expect(f.denied(await f.run('sync-cache --fourth', { taskId: null }))).toMatch(STOP);
  });

  it.each(['done', 'cancelled', 'obsolete'] as const)('is revoked when the task goes to %s', async (status) => {
    const f = gateFixture();
    await f.run('sync-cache --all');
    f.team.guardCards.press(f.cards()[0]!.id, 'task');
    expect(await f.run('sync-cache --all')).toEqual({ continue: true });
    f.team.setTaskStatus(f.task.id, status, OWNER);
    const [g] = f.db.all<GrantRow>('guard_grants', "kind = 'task'");
    expect(g).toMatchObject({ revokedWhy: `задача: ${status}` });
    expect(g!.revokedAt).not.toBeNull();
    expect(f.denied(await f.run('sync-cache --all'))).toMatch(STOP);
  });

  it('is not offered without a task of the turn, and the server refuses it (400)', async () => {
    const f = gateFixture();
    await f.run('sync-cache --all', { taskId: null });
    const card = f.cards()[0]!;
    expect(f.team.guardCards.options(card)).toEqual({ once: true, task: false, always: true, reject: true });
    expect(() => f.team.guardCards.press(card.id, 'task')).toThrow(expect.objectContaining({ status: 400 }));
    expect(f.cards()[0]!.status).toBe('open');
  });

  it('is not offered once the task is closed', async () => {
    const f = gateFixture();
    await f.run('sync-cache --all');
    f.team.setTaskStatus(f.task.id, 'cancelled', OWNER);
    expect(f.team.guardCards.options(f.cards()[0]!).task).toBe(false);
  });
});

describe('an irreversible class: only Once', () => {
  it('by the parser: only Once on the card; For this task and Allow always are refused on the server', async () => {
    const f = gateFixture();
    f.classes.set('drop-branch old', 'repo.delete');
    await f.run('drop-branch old');
    const card = f.cards()[0]!;
    expect(f.team.guardCards.options(card)).toEqual({ once: true, task: false, always: false, reject: true });
    expect(() => f.team.guardCards.press(card.id, 'task')).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => f.team.guardCards.press(card.id, 'always')).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => f.team.guardGrantStore.issue(card, 'task')).toThrow(/только «один раз»/);
    expect(f.db.all('guard_grants')).toHaveLength(0);
    expect(f.team.guardCards.press(card.id, 'once').status).toBe('once');
    expect(await f.run('drop-branch old')).toEqual({ continue: true });
  });

  it('by the model only: the parser left it unknown, the service model said prod.irreversible', async () => {
    const f = gateFixture();
    f.classes.set('$DEMO_CMD wipe', 'unknown');
    f.opinion.model = { model: 'stub-model', classify: async () => 'prod.irreversible' };
    await f.run('$DEMO_CMD wipe');
    const card = f.cards()[0]!;
    expect(card).toMatchObject({ parserClass: 'unknown', class: 'prod.irreversible', modelClass: 'prod.irreversible', classBy: 'model' });
    expect(f.team.guardCards.options(card)).toEqual({ once: true, task: false, always: false, reject: true });
    expect(() => f.team.guardCards.press(card.id, 'task')).toThrow(expect.objectContaining({ status: 400 }));
  });

  it('a task grant written straight into the table for an irreversible class is not found and does not pass', async () => {
    const f = gateFixture();
    f.classes.set('drop-branch old', 'repo.delete');
    await f.run('drop-branch old');
    f.db.insert('guard_grants', { id: newId('gg'), cardId: f.cards()[0]!.id, kind: 'task', agentId: f.dev.id, projectId: f.p.id, taskId: f.task.id, class: 'repo.delete', commandHash: null, createdAt: now(), expiresAt: null });
    const ctx: DecideCtx = { agentId: f.dev.id, role: 'developer', projectId: f.p.id, taskId: f.task.id, mode: 'table', klass: 'repo.delete', call: { kind: 'shell', command: 'drop-branch old' }, hash: 'x' };
    expect(f.team.guardGrants.find(ctx)).toBeNull();
    expect(f.denied(await f.run('drop-branch old'))).toMatch(STOP);
    expect(f.lastParser().decision).toBe('ask_owner');
  });

  it('cardOptions: an irreversible model class alone keeps the card to Once', () => {
    expect(cardOptions({ klass: 'prod.change', modelClass: 'prod.irreversible', taskId: 't_1', taskOpen: true })).toEqual({ once: true, task: false, always: false, reject: true });
    expect(cardOptions({ klass: 'prod.change', modelClass: null, taskId: 't_1', taskOpen: true })).toEqual({ once: true, task: true, always: true, reject: true });
    expect(cardOptions({ klass: 'unknown', modelClass: null, taskId: 't_1', taskOpen: true })).toEqual({ once: true, task: true, always: false, reject: true });
  });

  it('grantKindsFor agrees with what decide() lets a grant cover, over every class', () => {
    const table = { decide: () => 1 as const };
    for (const k of CLASSES) {
      const ctx: DecideCtx = { agentId: 'a_1', role: 'developer', projectId: 'p_1', taskId: 't_1', mode: 'table', klass: k, call: { kind: 'shell', command: 'x' }, hash: 'h' };
      const task: Grant = { kind: 'task', id: 'g1', klass: k, agentId: 'a_1', taskId: 't_1' };
      const once: Grant = { kind: 'once', id: 'g2', klass: k, agentId: 'a_1', hash: 'h' };
      const viaTask = decide(ctx, { table, grants: { find: () => task, consume: () => true } }).action === 'run';
      expect(viaTask, k).toBe(grantKindsFor({ klass: k }).includes('task'));
      expect(viaTask, k).toBe(!isIrreversible(k));
      expect(decide(ctx, { table, grants: { find: () => once, consume: () => true } }).action, k).toBe('run');
      expect(grantCovers({ ...once, hash: 'other' }, ctx), k).toBe(false);
    }
  });
});

describe('decide()', () => {
  const base = (klass: ClassId, over: Partial<DecideCtx> = {}): DecideCtx => ({ agentId: 'a_1', role: 'developer', projectId: 'p_1', taskId: 't_1', mode: 'table', klass, call: { kind: 'shell', command: 'x' }, hash: 'h', ...over });
  const any: Grant = { kind: 'once', id: 'g', klass: 'repo.write', agentId: 'a_1', hash: 'h' };
  it('people and current go to the owner without looking at grants; grants only where the table says 1', () => {
    let asked = 0; const grants = { find: () => { asked++; return any; }, consume: () => true };
    expect(decide(base('repo.write', { call: { kind: 'people', messageId: 'm_1' } }), { table: { decide: () => 3 }, grants }).action).toBe('ask_owner');
    expect(decide(base('repo.write', { mode: 'current' }), { table: { decide: () => 3 }, grants }).action).toBe('ask_owner');
    expect(decide(base('repo.write'), { table: { decide: () => 3 }, grants })).toMatchObject({ action: 'run', level: 3 });
    expect(decide(base('repo.write'), { table: { decide: () => 2 }, grants })).toMatchObject({ action: 'run_review', level: 2 });
    expect(asked).toBe(0);
    expect(decide(base('repo.write'), { table: { decide: () => 1 }, grants })).toMatchObject({ action: 'run', level: 1, grant: any });
    expect(asked).toBe(1);
    expect(decide(base('repo.write'), { table: { decide: () => 1 } })).toMatchObject({ action: 'ask_owner', level: 1 });
    expect(decide(base('repo.write'), { table: { decide: () => 1 }, grants: noGrants }).action).toBe('ask_owner');
  });
});

describe('Allow always', () => {
  it('turns allow_always on for the class, and the repeat passes once', async () => {
    const f = gateFixture();
    f.classes.set('restart-service demo', 'prod.change');
    await f.run('restart-service demo');
    const card = f.cards()[0]!;
    expect(f.team.guardCards.press(card.id, 'always').status).toBe('always');
    expect(f.db.query<{ a: number }>("SELECT allow_always a FROM guard_classes WHERE klass = 'prod.change'")[0]!.a).toBe(1);
    expect(f.team.guardTable.decide('prod.change', 'developer', f.p.id)).toBe(3);
    expect(await f.run('restart-service demo')).toEqual({ continue: true });
    expect(f.lastParser().decision).toBe('run');
  });

  it('is not offered where the toggle is not (unknown), and the server refuses it', async () => {
    const f = gateFixture();
    f.classes.set('$DEMO_CMD x', 'unknown');
    await f.run('$DEMO_CMD x');
    const card = f.cards()[0]!;
    expect(f.team.guardCards.options(card).always).toBe(false);
    expect(() => f.team.guardCards.press(card.id, 'always')).toThrow(expect.objectContaining({ status: 400 }));
    expect(f.db.query<{ a: number }>("SELECT allow_always a FROM guard_classes WHERE klass = 'unknown'")[0]!.a).toBe(0);
  });

  it('an answered card takes no second answer (409)', async () => {
    const f = gateFixture();
    await f.run('sync-cache --all');
    const card = f.cards()[0]!;
    f.team.guardCards.press(card.id, 'reject', 'нет');
    expect(() => f.team.guardCards.press(card.id, 'once')).toThrow(expect.objectContaining({ status: 409 }));
  });
});

describe('Reject with a comment', () => {
  it('the comment reaches the agent', async () => {
    const f = gateFixture();
    await f.run('sync-cache --all');
    const card = f.team.guardCards.press(f.cards()[0]!.id, 'reject', 'Сначала спроси Тимура про кэш');
    expect(card).toMatchObject({ status: 'rejected', comment: 'Сначала спроси Тимура про кэш', resolvedBy: 'owner' });
    expect(f.db.all('guard_grants')).toHaveLength(0);
    const w = f.wakes('guard_card').at(-1)! as Wakeup;
    expect(w.payload).toMatchObject({ cardId: card.id, action: 'reject', taskId: f.task.id });
    const prompt = f.runtime.wakePrompt(w);
    expect(prompt).toContain('Владелец отклонил команду');
    expect(prompt).toContain('Комментарий владельца: Сначала спроси Тимура про кэш');
    expect(f.denied(await f.run('sync-cache --all'))).toMatch(STOP);
  });
});

describe('three stops in a row on one task', () => {
  const series = (f: ReturnType<typeof gateFixture>) => f.reports().filter((e) => (e.payload as any).guardSeries);
  it('report to the owner once per series: the third stop, not the fourth', async () => {
    const f = gateFixture();
    await f.run('sync-cache --a'); await f.run('sync-cache --b');
    expect(series(f)).toHaveLength(0);
    await f.run('sync-cache --c');
    expect(series(f)).toHaveLength(1);
    const r = series(f)[0]!;
    expect(r).toMatchObject({ actorKind: 'agent', actorId: f.dev.id, taskId: f.task.id });
    expect((r.payload as any).text).toContain('3 команды подряд остановлены');
    await f.run('sync-cache --d');
    expect(series(f)).toHaveLength(1);
  });

  it('a command that ran starts the count again', async () => {
    const f = gateFixture();
    f.classes.set('fetch-remote', 'repo.read');
    for (const k of ['a', 'b', 'c']) await f.run(`sync-cache --${k}`);
    await f.run('fetch-remote');
    await f.run('sync-cache --d'); await f.run('sync-cache --e');
    expect(series(f)).toHaveLength(1);
    await f.run('sync-cache --f');
    expect(series(f)).toHaveLength(2);
  });

  it('an approval starts the count again; stops without a task or on another task are another count', async () => {
    const f = gateFixture();
    await f.run('sync-cache --a'); await f.run('sync-cache --b');
    f.team.guardCards.press(f.cards()[0]!.id, 'once');
    f.later(1000);
    await f.run('sync-cache --c'); await f.run('sync-cache --d');
    expect(series(f)).toHaveLength(0);
    await f.run('sync-cache --x', { taskId: null }); await f.run('sync-cache --y', { taskId: null }); await f.run('sync-cache --z', { taskId: null });
    expect(series(f)).toHaveLength(0);
    await f.run('sync-cache --e');
    expect(series(f)).toHaveLength(1);
  });
});

describe('guard=current', () => {
  it('stops nothing, writes shadow rows, never looks at grants and opens no card', async () => {
    const f = gateFixture('current');
    f.classes.set('drop-branch old', 'repo.delete');
    // a grant that would cover the command, should anything look
    f.db.insert('guard_grants', { id: newId('gg'), cardId: 'gk_none', kind: 'task', agentId: f.dev.id, projectId: f.p.id, taskId: f.task.id, class: 'repo.write.bulk', commandHash: null, createdAt: now(), expiresAt: null });
    const find = vi.spyOn(f.team.guardGrants, 'find'); const consume = vi.spyOn(f.team.guardGrants, 'consume');
    for (const cmd of ['sync-cache --all', 'drop-branch old', 'sync-cache --b', 'sync-cache --c']) expect(await f.run(cmd)).toEqual({ continue: true });
    expect(f.parserRows().every((r) => r.decision === 'shadow' && r.mode === 'current')).toBe(true);
    expect(find).not.toHaveBeenCalled(); expect(consume).not.toHaveBeenCalled();
    expect(f.cards()).toHaveLength(0);
    expect(f.reports()).toHaveLength(0);
  });
});

describe('the guard fails closed in table mode', () => {
  it('an error opening the card denies the command and tells the agent to report it', async () => {
    const f = gateFixture();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const out = await f.run('sync-cache --all', { ownerAsk: { ask: async () => { throw new Error('database is locked'); } } });
    expect(f.denied(out)).toContain('owner_report');
    expect(f.lastParser().decision).toBe('refuse');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('guard decision failed: database is locked'));
  });

  it('outside calls are not moved to cards: they go to the fallback', async () => {
    const f = gateFixture();
    const { guardOwnerAsk } = await import('../src/guard/cards.js');
    const asked: string[] = [];
    const ask = guardOwnerAsk(f.team, { ask: async (ctx) => { asked.push(ctx.call.kind); return { requestId: 'req_1' }; } });
    const r = await ask.ask({ agentId: f.dev.id, role: 'developer', projectId: f.p.id, taskId: null, mode: 'table', klass: 'unknown', call: { kind: 'outside_call', server: 'mail', tool: 'send', params: { to: 'demo@example.test' } }, hash: 'h' }, { why: 'x', guardRowId: 'gc_x' });
    expect(r).toEqual({ requestId: 'req_1' });
    expect(asked).toEqual(['outside_call']);
    expect(f.cards()).toHaveLength(0);
  });
});

describe('review fixes', () => {
  it('a model row in table mode never carries the parser\'s pending; the decision stays on the parser row', async () => {
    const f = gateFixture();
    f.classes.set('$DEMO_CMD wipe', 'unknown');
    f.opinion.model = { model: 'stub-model', classify: async () => 'prod.irreversible' };
    await f.run('$DEMO_CMD wipe');
    const model = f.db.all<{ decision: string }>('guard_checks', "source = 'model'");
    expect(model).toHaveLength(1);
    expect(model[0]!.decision).toBe('shadow');
    expect(f.lastParser().decision).toBe('ask_owner');
    expect(f.db.query("SELECT 1 FROM guard_checks WHERE decision = 'pending'")).toHaveLength(0);
  });

  it('after an approval of a command with a secret the agent is told to repeat its own command, not the masked text', async () => {
    const f = gateFixture();
    await f.run('sync-cache --token demo-secret-value-123');
    const card = f.cards()[0]!;
    expect(card.command).toBe('sync-cache --token ***');
    f.team.guardCards.press(card.id, 'once');
    const prompt = f.runtime.wakePrompt(f.wakes('guard_card').at(-1)!);
    expect(prompt).toContain('повтори свою исходную команду из этой сессии, а не этот текст');
    expect(prompt).not.toContain('demo-secret-value-123');
    // without a mask marker the hint is not there
    await f.run('sync-cache --plain');
    f.team.guardCards.press(f.cards().find((c) => c.status === 'open')!.id, 'once');
    expect(f.runtime.wakePrompt(f.wakes('guard_card').at(-1)!)).not.toContain('исходную команду');
  });

  it('the hosts on a card are masked', async () => {
    const f = gateFixture();
    const classify = async (command: string, env: any) => { env.hosts.place('demo-secret-value-123.example.test'); return { class: 'repo.write.bulk' as const, parts: [{ text: command, axes: { action: 'write' as const, place: 'repo' as const, reversibility: 'reversible' as const, scope: 'bulk' as const }, class: 'repo.write.bulk' as const, why: 'x' }], why: 'x' }; };
    await f.run('sync-cache --all', { classify });
    expect(f.cards()[0]!.hosts).toEqual(['***.example.test']);
  });
});
