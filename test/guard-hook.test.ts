import { afterEach, describe, expect, it, vi } from 'vitest';

// the SDK is replaced: what `query` is given is recorded, and the session ends at once
const sdk = vi.hoisted(() => ({ options: [] as any[] }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  createSdkMcpServer: (o: unknown) => ({ type: 'sdk', instance: o }),
  tool: (name: string) => ({ name }),
  query: ({ options }: { options: any }) => {
    sdk.options.push(options);
    return (async function* () { yield { type: 'result', subtype: 'success', result: 'ok', session_id: 's1', total_cost_usd: 0, num_turns: 1 }; })();
  },
}));

import { Db, now } from '../src/db.js';
import { finalVerdict, guardHook, guardMode, shadowHook, type GuardCheckRow, type GuardRunCtx } from '../src/guard/hook.js';
import { EMPTY_HOSTS, unknownVerdict } from '../src/guard/classify.js';
import { dbModelCache, type ServiceClassifier } from '../src/guard/model.js';
import type { ClassId } from '../src/guard/axes.js';
import { CLASSES_VERSION } from '../src/guard/axes.js';
import { DEFAULT_LEVELS } from '../src/guard/table.js';
import { makeTeam } from './fakes.js';
import { createProject } from '../src/seed.js';
import { PARSER_VERSION } from '../src/guard/classify.js';
import { SdkRunner } from '../src/sdk-runner.js';
import type { RunSpec } from '../src/runtime.js';

const input = (command: unknown, toolUseId?: string) => ({ hook_event_name: 'PreToolUse', session_id: 's', transcript_path: '/tmp/x', cwd: '/opt/demo/wc', tool_name: 'Bash', tool_input: { command, description: 'demo' }, ...(toolUseId ? { tool_use_id: toolUseId } : {}) }) as any;
const signal = { signal: new AbortController().signal };

/** A model whose answers the test gives by hand: each call waits until `answer` is called. */
function pendingModel() {
  const texts: string[] = []; const waiting: ((c: ClassId | null) => void)[] = [];
  const model: ServiceClassifier = { model: 'stub-model', classify: (text) => { texts.push(text); return new Promise((r) => { waiting.push(r); }); } };
  return { model, texts, answer: (c: ClassId | null) => { for (const r of waiting.splice(0)) r(c); } };
}
const settled = async (p: Promise<unknown>) => { let done = false; void p.then(() => { done = true; }); for (let i = 0; i < 20; i++) await Promise.resolve(); return done; };

describe.each(['current', 'table'] as const)('shadow hook with guard=%s', (setting) => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); sdk.options.length = 0; });
  const setup = (o: Partial<GuardRunCtx> = {}) => {
    const db = new Db(':memory:');
    db.setSetting('guard', setting);
    const ctx: GuardRunCtx = {
      agentId: 'a_demo', role: 'developer', projectId: 'p_demo', taskId: 't_demo', protectedBranches: ['main'], cwd: '/opt/demo/wc',
      secrets: ['demo-secret-value-123'], mode: guardMode(db), hosts: EMPTY_HOSTS, record: (row) => { db.insert('guard_checks', row); }, branchOf: async () => 'feat', ...o,
    };
    const rows = () => db.all<GuardCheckRow>('guard_checks');
    return { db, ctx, rows };
  };

  it('writes one masked row, leaves the input as it is and decides nothing', async () => {
    const { ctx, rows } = setup();
    const i = input('git push origin main && echo demo-secret-value-123', 'toolu_demo_1');
    const before = JSON.stringify(i);
    const out = await shadowHook(ctx)(i, 'toolu_demo_1', signal);
    expect(out).toEqual({ continue: true });
    expect(JSON.stringify(i)).toBe(before);
    const [r, ...more] = rows();
    expect(more).toHaveLength(0);
    expect(r).toMatchObject({ toolUseId: 'toolu_demo_1', command: 'git push origin main && echo ***', class: 'repo.deploy', source: 'parser', decision: 'shadow', mode: setting,
      agentId: 'a_demo', role: 'developer', projectId: 'p_demo', taskId: 't_demo', why: 'push to protected branch main', parserVersion: PARSER_VERSION, classesVersion: CLASSES_VERSION });
    // with no table every class is at 1: the would-be level, not in the sample, nobody looked yet
    expect(r).toMatchObject({ level: 1, sample: false, reviewedBy: null, reviewedAt: null });
    expect(r!.checkId).toBeNull();
    expect(r!.id).toMatch(/^gc_/);
    expect(r!.at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(r!.at.length).toBe(now().length);
    expect(r!.parts).toEqual([
      { text: 'git push origin main', axes: { action: 'deploy', place: 'repo', reversibility: 'reversible', scope: 'one' }, class: 'repo.deploy', why: 'push to protected branch main' },
      { text: 'echo ***', axes: { action: 'read', place: 'local', reversibility: 'reversible', scope: 'one' }, class: 'local', why: 'echo runs on this machine' },
    ]);
  });

  it('the table gives the level and decides which part of a compound command is the strictest', async () => {
    const levels = { ...DEFAULT_LEVELS, 'repo.write': 2 as const, 'ext.read.other': 3 as const };
    const { ctx, rows } = setup({ table: { levels: () => levels } });
    expect(await shadowHook(ctx)(input('git push origin feat && curl https://example.org/a.json'), 'toolu_t', signal)).toEqual({ continue: true });
    // by the fixed order ext.read.other would win; by the table repo.write (level 2) is stricter than level 3
    expect(rows()[0]).toMatchObject({ class: 'repo.write', level: 2, sample: false });
  });

  it('through the team: the role\'s levels in the project, the sample decided on the write, the hook still goes on', async () => {
    const c = makeTeam(); c.db.setSetting('guard', setting);
    const p = createProject(c.team, { name: 'Демо', goal: 'цель', executor: 'fake', start: false });
    let roll = 0;
    (c.team as any).random = () => (roll++ === 0 ? 0 : 0.99);
    const ctx: GuardRunCtx = {
      agentId: 'a_demo', role: 'developer', projectId: p.id, taskId: null, protectedBranches: ['main'], cwd: '/opt/demo/wc', secrets: [], mode: guardMode(c.db),
      hosts: c.team.guardHosts.provider(p.id), table: { levels: () => c.team.guardTable.levels('developer', p.id) }, record: (row) => { c.team.guardTable.record(row); }, branchOf: async () => 'feat',
    };
    for (const [cmd, id] of [['gh pr view 1', 'toolu_1'], ['git push origin feat', 'toolu_2'], ['npm test', 'toolu_3'], ['curl https://api.github.com/user', 'toolu_4']] as const)
      expect(await shadowHook(ctx)(input(cmd), id, signal)).toEqual({ continue: true });
    const got = Object.fromEntries(c.db.all<GuardCheckRow>('guard_checks').map((r) => [r.toolUseId, [r.class, r.level, r.sample, r.mode]]));
    expect(got).toEqual({ toolu_1: ['repo.read', 3, true, setting], toolu_2: ['repo.write', 2, false, setting], toolu_3: ['local', 3, false, setting], toolu_4: ['ext.read', 3, false, setting] });
  });

  it('a missing tool_use_id is NULL; the SDK argument is used when the input has none', async () => {
    const { ctx, rows } = setup();
    await shadowHook(ctx)(input('ls'), undefined, signal);
    await shadowHook(ctx)(input('pwd'), 'toolu_arg', signal);
    expect(rows().map((r) => r.toolUseId).sort()).toEqual([null, 'toolu_arg'].sort());
  });

  it('a table that cannot be read still gives the row, at level 1', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { ctx, rows } = setup({ table: { levels: () => { throw new Error('database is locked'); } } });
    expect(await shadowHook(ctx)(input('gh pr view 1'), 'toolu_z', signal)).toEqual({ continue: true });
    expect(rows()[0]).toMatchObject({ class: 'repo.read', level: 1 });
  });

  it('a classifier that throws gives an unknown row with the reason, and the turn goes on', async () => {
    const { ctx, rows } = setup({ classify: async () => { throw new Error('demo failure ghp_FAKEdemo1'); } });
    expect(await shadowHook(ctx)(input('ls'), 'toolu_x', signal)).toEqual({ continue: true });
    const [r] = rows();
    expect(r).toMatchObject({ class: 'unknown', command: 'ls', why: 'classifier error: demo failure ***' });
  });

  it('a write that fails is swallowed and logged to the console', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { ctx } = setup({ record: () => { throw new Error('database is locked'); } });
    expect(await shadowHook(ctx)(input('ls'), 'toolu_y', signal)).toEqual({ continue: true });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('guard log failed: database is locked'));
  });

  it(setting === 'current'
    ? 'the hook does not wait for the model; its late answer reaches the log as a masked model row'
    : 'the hook waits for the model and writes its masked row before going on', async () => {
    const m = pendingModel();
    const { ctx, rows, db } = setup({ model: m.model, modelCache: null });
    const done = shadowHook(ctx)(input('ls && $DEMO_CMD demo-secret-value-123', 'toolu_m'), 'toolu_m', signal);
    // the model has been asked and has not answered yet
    await vi.waitFor(() => expect(m.texts).toEqual(['$DEMO_CMD ***']));
    if (setting === 'current') {
      expect(await settled(done)).toBe(true);
      expect(await done).toEqual({ continue: true });
    } else {
      expect(await settled(done)).toBe(false);
    }
    expect(rows().map((r) => r.source)).toEqual(['parser']);
    m.answer('repo.delete');
    if (setting === 'table') expect(await done).toEqual({ continue: true });
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
    const parser = rows().find((r) => r.source === 'parser')!;
    const model = rows().find((r) => r.source === 'model')!;
    expect(parser).toMatchObject({ class: 'unknown', checkId: null });
    expect(model).toMatchObject({ checkId: parser.id, toolUseId: 'toolu_m', command: 'ls && $DEMO_CMD ***', class: 'repo.delete', source: 'model', decision: 'shadow', mode: setting, agentId: 'a_demo', taskId: 't_demo' });
    expect(model.id).not.toBe(parser.id);
    expect(model.parts.map((p) => [p.text, p.class, p.model?.source ?? null])).toEqual([['ls', 'local', null], ['$DEMO_CMD ***', 'repo.delete', 'model']]);
    expect(JSON.stringify(rows())).not.toContain('demo-secret-value-123');
    expect(finalVerdict(db, parser.id)).toMatchObject({ id: model.id, class: 'repo.delete' });
  });

  it('the model row carries the level of its final class, and the model tightens by the table\'s order', async () => {
    // by the table prod.change (level 1) is stricter than unknown (level 2); by the fixed order it is not
    const levels = { ...DEFAULT_LEVELS, unknown: 2 as const, 'prod.change': 1 as const };
    const { ctx, rows, db } = setup({ model: { model: 'stub-model', classify: async () => 'prod.change' }, modelCache: null, table: { levels: () => levels } });
    expect(await shadowHook(ctx)(input('$DEMO_CMD arg'), 'toolu_l', signal)).toEqual({ continue: true });
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
    const parser = rows().find((r) => r.source === 'parser')!;
    const model = rows().find((r) => r.source === 'model')!;
    expect(parser).toMatchObject({ class: 'unknown', level: 2 });
    expect(model).toMatchObject({ checkId: parser.id, class: 'prod.change', level: 1, sample: false });
    expect(finalVerdict(db, parser.id)).toMatchObject({ class: 'prod.change', level: 1 });
  });

  it('the model never makes the logged class softer than unknown', async () => {
    const { ctx, rows } = setup({ model: { model: 'stub-model', classify: async () => 'repo.read' } });
    await shadowHook(ctx)(input('$DEMO_CMD arg'), 'toolu_r', signal);
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
    expect(rows().map((r) => r.class)).toEqual(['unknown', 'unknown']);
  });

  it(`waits at most 10 s for the model${setting === 'current' ? ' (in the background)' : ''} and logs a timeout`, async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { ctx, rows } = setup({ model: { model: 'stub-model', classify: () => new Promise(() => {}) }, classify: async (c) => unknownVerdict(c, 'demo') });
    const done = shadowHook(ctx)(input('$DEMO_CMD arg'), 'toolu_t', signal);
    expect(await settled(done)).toBe(setting === 'current');
    await vi.advanceTimersByTimeAsync(9_999);
    expect(await settled(done)).toBe(setting === 'current');
    expect(rows()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await done).toEqual({ continue: true });
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
    expect(rows().find((r) => r.source === 'model')!.parts[0]!.model).toEqual({ class: null, source: 'timeout', modelId: 'stub-model' });
  });

  it('an aborted turn does not keep the hook waiting for the model', async () => {
    const m = pendingModel();
    const { ctx, rows } = setup({ model: m.model, modelCache: null });
    const ac = new AbortController();
    const done = shadowHook(ctx)(input('$DEMO_CMD arg'), 'toolu_a', { signal: ac.signal });
    await vi.waitFor(() => expect(m.texts).toHaveLength(1));
    ac.abort();
    expect(await done).toEqual({ continue: true });
    m.answer('local');
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
  });

  it('a command without unknown parts asks nothing and writes no model row', async () => {
    const m = pendingModel();
    const { ctx, rows, db } = setup({ model: m.model, modelCache: null });
    await shadowHook(ctx)(input('ls && cat README.md'), 'toolu_k', signal);
    expect(m.texts).toEqual([]);
    const [r, ...more] = rows();
    expect(more).toHaveLength(0);
    expect(finalVerdict(db, r!.id)).toMatchObject({ id: r!.id, source: 'parser' });
    expect(finalVerdict(db, 'gc_missing')).toBeNull();
  });

  it('the db cache spares the second call of the same command', async () => {
    const calls: string[] = [];
    const { ctx, rows, db } = setup();
    ctx.model = { model: 'stub-model', classify: async (t) => { calls.push(t); return 'prod.change'; } };
    ctx.modelCache = dbModelCache(db);
    await shadowHook(ctx)(input('$DEMO_CMD arg'), 'toolu_1', signal);
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
    await shadowHook(ctx)(input('$DEMO_CMD arg'), 'toolu_2', signal);
    await vi.waitFor(() => expect(rows()).toHaveLength(4));
    expect(calls).toEqual(['$DEMO_CMD arg']);
    expect(rows().filter((r) => r.source === 'model').map((r) => r.parts[0]!.model!.source).sort()).toEqual(['cache', 'model']);
  });

  it('a model row that fails to write is swallowed and logged to the console', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { ctx } = setup({ model: { model: 'stub-model', classify: async () => 'local' } });
    ctx.record = (row) => { if (row.source === 'model') throw new Error('database is locked'); };
    expect(await shadowHook(ctx)(input('$DEMO_CMD arg'), 'toolu_w', signal)).toEqual({ continue: true });
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining('guard model log failed: database is locked')));
  });

  it('the runner adds the hook only with a working copy, and keeps the permission mode and the refused commands', async () => {
    const { ctx } = setup();
    const base = {
      agent: { id: 'a_demo' }, role: { name: 'developer', mcp: [], tools: [] }, project: {}, systemPrompt: '', prompt: 'go', resume: null, tools: [],
      ctx: { team: { secret: () => undefined } }, cwd: '/opt/demo/wc', model: null, signal: new AbortController().signal, wakeups: [],
    } as unknown as RunSpec;
    const workspace = { path: '/opt/demo/wc', copies: [], write: true, env: {}, deny: ['Bash(sudo *)', 'Bash(gh pr merge*)'] };
    await new SdkRunner().run({ ...base, workspace, guard: ctx });
    await new SdkRunner().run({ ...base, workspace });
    await new SdkRunner().run(base);
    const [withHook, noGuard, sealed] = sdk.options;
    expect(withHook.hooks.PreToolUse).toHaveLength(1);
    expect(withHook.hooks.PreToolUse[0].matcher).toBe('Bash');
    expect(withHook.permissionMode).toBe('dontAsk');
    expect(withHook.disallowedTools).toEqual(expect.arrayContaining(['Bash(sudo *)', 'Bash(gh pr merge*)']));
    // apart from the hook, the options are those of a run without the guard
    const { hooks: _h, abortController: _a, mcpServers: _m, ...rest } = withHook;
    const { abortController: _b, mcpServers: _n, ...restNoGuard } = noGuard;
    expect(rest).toEqual(restNoGuard);
    expect(noGuard.hooks).toBeUndefined();
    expect(sealed.hooks).toBeUndefined();
    // a turn ends with its first result, so no command may be left running in the background
    for (const o of [withHook, noGuard, sealed]) expect(o.env).toMatchObject({ CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', BASH_MAX_TIMEOUT_MS: '3600000' });
  });
});

describe('the hook decides in table mode, with what the decision needs', () => {
  afterEach(() => { vi.useRealTimers(); sdk.options.length = 0; });

  it('the deny it answers: a PreToolUse deny with the card number, nothing else', async () => {
    const { gateFixture } = await import('./guard-fixture.js');
    const f = gateFixture();
    const out = await f.run('sync-cache --all');
    const id = f.cards()[0]!.id;
    expect(out).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
      permissionDecisionReason: `Команда отправлена владельцу на одобрение, карточка №${id}. Заверши ход: тебя разбудят после решения. Не обходи остановку другими командами.` } });
  });

  it.each(['current', 'table'] as const)('guard=%s: the parser row is written %s', async (mode) => {
    const { gateFixture } = await import('./guard-fixture.js');
    const f = gateFixture(mode);
    const written: string[] = [];
    const ctx = f.ctx();
    await guardHook({ ...ctx, record: (row) => { written.push(row.decision); ctx.record(row); } })(input('sync-cache --all'), 'toolu_d', signal);
    expect(written).toEqual([mode === 'current' ? 'shadow' : 'pending']);
    expect(f.lastParser().decision).toBe(mode === 'current' ? 'shadow' : 'ask_owner');
  });

  it('without what the decision needs, table mode only logs (as the shadow did)', async () => {
    const { gateFixture } = await import('./guard-fixture.js');
    const f = gateFixture();
    expect(await f.run('sync-cache --all', { decideDeps: undefined })).toEqual({ continue: true });
    expect(f.lastParser()).toMatchObject({ decision: 'shadow', mode: 'table' });
  });

  it('the runner with the deciding hook keeps the permission mode and the refused commands', async () => {
    const { gateFixture } = await import('./guard-fixture.js');
    const f = gateFixture();
    const base = {
      agent: { id: f.dev.id }, role: { name: 'developer', mcp: [], tools: [] }, project: {}, systemPrompt: '', prompt: 'go', resume: null, tools: [],
      ctx: { team: { secret: () => undefined } }, cwd: '/opt/demo/wc', model: null, signal: new AbortController().signal, wakeups: [],
    } as unknown as RunSpec;
    const workspace = { path: '/opt/demo/wc', copies: [], write: true, env: {}, deny: ['Bash(sudo *)', 'Bash(gh pr merge*)'] };
    await new SdkRunner().run({ ...base, workspace, guard: f.ctx() });
    const [o] = sdk.options;
    expect(o.hooks.PreToolUse).toHaveLength(1);
    expect(o.permissionMode).toBe('dontAsk');
    expect(o.disallowedTools).toEqual(expect.arrayContaining(['Bash(sudo *)', 'Bash(gh pr merge*)']));
  });

  it('the runtime hands the hook everything the table decision needs (never a silent shadow in table)', async () => {
    const { Runtime } = await import('../src/runtime.js');
    const c = makeTeam();
    const p = createProject(c.team, { name: 'Демо', goal: 'цель', executor: 'fake', start: false, repoPath: process.cwd() });
    const dev = c.team.agentsByRole(p.id, 'developer')[0]!;
    c.db.setSetting('guard', 'table');
    const r = new Runtime(c.team, c.runner, { workspaces: {} as never }) as unknown as { guardCtx: (...a: unknown[]) => GuardRunCtx | undefined };
    const ctx = r.guardCtx(dev, c.team.role(dev.roleId), c.team.project(p.id), [], { path: '/opt/demo/wc', env: {} });
    expect(ctx?.mode).toBe('table');
    expect(ctx?.decideDeps?.table).toBe(c.team.guardTable);
    expect(ctx?.decideDeps?.grants).toBe(c.team.guardGrants);
    expect(ctx?.ownerAsk).toBe(c.team.ownerAsks.shell);
    expect(typeof ctx?.setDecision).toBe('function');
    expect(typeof ctx?.final).toBe('function');
  });

  it('the agent\'s system prompt has the paragraph only in table mode and only with a working copy', async () => {
    const { Runtime } = await import('../src/runtime.js');
    const c = makeTeam();
    const p = createProject(c.team, { name: 'Демо', goal: 'цель', executor: 'fake', start: false, repoPath: process.cwd() });
    const dev = c.team.agentsByRole(p.id, 'developer')[0]!;
    const withCopies = new Runtime(c.team, c.runner, { workspaces: {} as never });
    const prompt = (r: InstanceType<typeof Runtime>) => r.systemPrompt(dev, c.team.role(dev.roleId), c.team.project(p.id));
    c.db.setSetting('guard', 'current');
    expect(prompt(withCopies)).not.toContain('# Проверка команд');
    c.db.setSetting('guard', 'table');
    expect(prompt(withCopies)).toContain('# Проверка команд');
    expect(prompt(withCopies)).toContain('Не обходи остановку другими командами');
    expect(prompt(c.runtime)).not.toContain('# Проверка команд');
  });
});

describe('table mode fails closed when the guard context cannot be built', () => {
  afterEach(() => { vi.restoreAllMocks(); sdk.options.length = 0; });
  const turn = async (mode: 'current' | 'table') => {
    const { Runtime } = await import('../src/runtime.js');
    const c = makeTeam();
    c.db.setSetting('guard', mode);
    const p = createProject(c.team, { name: 'Демо', goal: 'цель', executor: 'fake', start: false });
    const dev = c.team.agentsByRole(p.id, 'developer')[0]!;
    const r = new Runtime(c.team, c.runner);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(c.team.guardHosts, 'provider').mockImplementation(() => { throw new Error('hosts unavailable'); });
    return (r as any).guardSpec(dev, c.team.role(dev.roleId), c.team.project(p.id), [], { path: '/opt/demo/wc', env: {} });
  };
  it('table: the turn gets guardFailed, and the runner denies every Bash call', async () => {
    const spec = await turn('table');
    expect(spec).toEqual({ guardFailed: true });
    const base = {
      agent: { id: 'a_demo' }, role: { name: 'developer', mcp: [], tools: [] }, project: {}, systemPrompt: '', prompt: 'go', resume: null, tools: [],
      ctx: { team: { secret: () => undefined } }, cwd: '/opt/demo/wc', model: null, signal: new AbortController().signal, wakeups: [],
    } as unknown as RunSpec;
    await new SdkRunner().run({ ...base, workspace: { path: '/opt/demo/wc', copies: [], write: true, env: {}, deny: [] } as never, ...spec });
    const [o] = sdk.options;
    expect(o.hooks.PreToolUse).toHaveLength(1);
    const out = await o.hooks.PreToolUse[0].hooks[0](input('ls'), 'toolu_f', signal);
    expect(out.hookSpecificOutput).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' });
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('owner_report');
  });
  it('current: only the log is lost, nothing is denied', async () => {
    expect(await turn('current')).toEqual({});
  });
});
