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
import { guardMode, shadowHook, type GuardCheckRow, type GuardRunCtx } from '../src/guard/hook.js';
import { EMPTY_HOSTS } from '../src/guard/classify.js';
import { CLASSES_VERSION } from '../src/guard/axes.js';
import { DEFAULT_LEVELS } from '../src/guard/table.js';
import { makeTeam } from './fakes.js';
import { createProject } from '../src/seed.js';
import { PARSER_VERSION } from '../src/guard/classify.js';
import { SdkRunner } from '../src/sdk-runner.js';
import type { RunSpec } from '../src/runtime.js';

const input = (command: unknown, toolUseId?: string) => ({ hook_event_name: 'PreToolUse', session_id: 's', transcript_path: '/tmp/x', cwd: '/opt/demo/wc', tool_name: 'Bash', tool_input: { command, description: 'demo' }, ...(toolUseId ? { tool_use_id: toolUseId } : {}) }) as any;
const signal = { signal: new AbortController().signal };

describe.each(['current', 'table'] as const)('shadow hook with guard=%s', (setting) => {
  afterEach(() => { vi.restoreAllMocks(); sdk.options.length = 0; });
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
  });
});
