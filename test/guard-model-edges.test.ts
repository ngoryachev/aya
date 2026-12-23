import { afterEach, describe, expect, it, vi } from 'vitest';

// the SDK is replaced: `query` records its options and yields what the test sets, or waits for the abort
const sdk = vi.hoisted(() => ({ calls: [] as any[], hang: false }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  createSdkMcpServer: (o: unknown) => ({ type: 'sdk', instance: o }),
  tool: (name: string) => ({ name }),
  query: (args: { prompt: unknown; options: any }) => {
    sdk.calls.push(args);
    const ac: AbortController = args.options.abortController;
    return (async function* () {
      if (sdk.hang) await new Promise((_r, reject) => { ac.signal.addEventListener('abort', () => reject(new Error('aborted'))); });
      yield { type: 'result', subtype: 'success', result: 'local', session_id: 's1', total_cost_usd: 0, num_turns: 1 };
    })();
  },
}));

import { Db } from '../src/db.js';
import { byStrictness, CLASSES, type ClassId } from '../src/guard/axes.js';
import { EMPTY_HOSTS, type Part, type Verdict } from '../src/guard/classify.js';
import { finalVerdict, guardMode, shadowHook, type GuardCheckRow, type GuardRunCtx } from '../src/guard/hook.js';
import { dbModelCache, modelStep, PROMPT_VERSION, sdkClassifier, type ServiceClassifier } from '../src/guard/model.js';
import { PARSER_VERSION } from '../src/guard/classify.js';
import { CLASSES_VERSION } from '../src/guard/axes.js';
import { Runtime } from '../src/runtime.js';
import { makeTeam, ScriptRunner } from './fakes.js';

const NULL_AXES = { action: null, place: null, reversibility: null, scope: null };
const part = (text: string, cls: ClassId): Part => ({ text, axes: cls === 'unknown' ? { ...NULL_AXES } : { action: 'read', place: 'local', reversibility: 'reversible', scope: 'one' }, class: cls, why: `why ${text}` });
const input = (command: string, id: string) => ({ hook_event_name: 'PreToolUse', session_id: 's', transcript_path: '/tmp/x', cwd: '/opt/demo/wc', tool_name: 'Bash', tool_input: { command }, tool_use_id: id }) as any;
const signal = { signal: new AbortController().signal };
const settled = async (p: Promise<unknown>) => { let done = false; void p.then(() => { done = true; }); for (let i = 0; i < 20; i++) await Promise.resolve(); return done; };

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); sdk.calls.length = 0; sdk.hang = false; });

describe('model step edges', () => {
  it('several distinct unknown texts are asked in parallel: table mode waits 10 s in total, not 10 s per text', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const db = new Db(':memory:'); db.setSetting('guard', 'table');
    const texts: string[] = [];
    const ctx: GuardRunCtx = {
      agentId: 'a_demo', role: 'developer', projectId: 'p_demo', taskId: null, protectedBranches: ['main'], cwd: '/opt/demo/wc',
      secrets: [], mode: guardMode(db), hosts: EMPTY_HOSTS, record: (row) => { db.insert('guard_checks', row); }, branchOf: async () => 'feat',
      model: { model: 'stub-model', classify: (t) => { texts.push(t); return new Promise(() => {}); } },
      classify: async (c) => ({ class: 'unknown', parts: [part('$A one', 'unknown'), part('$B two', 'unknown'), part('$C three', 'unknown')], why: 'why $A one' }),
    };
    const done = shadowHook(ctx)(input('$A one; $B two; $C three', 'toolu_p'), 'toolu_p', signal);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(await settled(done)).toBe(false);
    expect(texts.sort()).toEqual(['$A one', '$B two', '$C three']);
    await vi.advanceTimersByTimeAsync(1);
    expect(await done).toEqual({ continue: true });
    const model = db.all<GuardCheckRow>('guard_checks').find((r) => r.source === 'model')!;
    expect(model.parts.map((p) => p.model?.source)).toEqual(['timeout', 'timeout', 'timeout']);
    expect(model.class).toBe('unknown');
  });

  it('the command class after the model is never softer than the parser class, for every answer', async () => {
    // a parser verdict whose class is the strictest of its parts; the model answers every class in turn
    for (const parserPart of CLASSES.filter((c) => c !== 'unknown')) {
      for (const answer of CLASSES) {
        const parts = [part('known', parserPart), part('$DEMO_CMD', 'unknown')];
        const cls = byStrictness(parserPart, 'unknown') > 0 ? parserPart : 'unknown';
        const before: Verdict = { class: cls, parts, why: null };
        const v = (await modelStep(before, { model: { model: 'm', classify: async () => answer }, secrets: [] }))!;
        expect(byStrictness(v.class, before.class)).toBeGreaterThanOrEqual(0);
        expect(byStrictness(v.parts[1]!.class, 'unknown')).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('an answer of `unknown` is a valid answer: cached, and a later hit still keeps the part unknown', async () => {
    const db = new Db(':memory:'); const cache = dbModelCache(db);
    const calls: string[] = [];
    const m: ServiceClassifier = { model: 'm', classify: async (t) => { calls.push(t); return 'unknown'; } };
    const v1 = await modelStep({ class: 'unknown', parts: [part('$X', 'unknown')], why: null }, { model: m, cache, secrets: [] });
    const v2 = await modelStep({ class: 'unknown', parts: [part('$X', 'unknown')], why: null }, { model: m, cache, secrets: [] });
    expect(calls).toEqual(['$X']);
    expect(v1!.parts[0]!.model!.source).toBe('model');
    expect(v2!.parts[0]!.model).toMatchObject({ class: 'unknown', source: 'cache' });
    expect(v2!.class).toBe('unknown');
  });

  it('a part whose secret differs only in the masked value shares one call within a command', async () => {
    const calls: string[] = [];
    const m: ServiceClassifier = { model: 'm', classify: async (t) => { calls.push(t); return 'ext.send'; } };
    const v = await modelStep({ class: 'unknown', parts: [part('$S demo-secret-aaa', 'unknown'), part('$S demo-secret-bbb', 'unknown')], why: null },
      { model: m, secrets: ['demo-secret-aaa', 'demo-secret-bbb'] });
    expect(calls).toEqual(['$S ***']);
    // the step's own parts keep the raw text (the log masks them)
    expect(v!.parts.map((p) => p.text)).toEqual(['$S demo-secret-aaa', '$S demo-secret-bbb']);
  });

  it('finalVerdict prefers the latest model row and ignores a model row id passed as the check id', () => {
    const db = new Db(':memory:');
    const row = (id: string, at: string, source: 'parser' | 'model', checkId: string | null, cls: ClassId) => ({ id, at, toolUseId: null, command: '$X', class: cls, parts: [], source, checkId, decision: 'shadow', mode: 'current', agentId: 'a', role: 'r', projectId: 'p', taskId: null, why: null, parserVersion: 'v', classesVersion: 1 });
    const t = Date.now();
    db.insert('guard_checks', row('gc_p', new Date(t).toISOString(), 'parser', null, 'unknown'));
    db.insert('guard_checks', row('gc_m1', new Date(t + 1).toISOString(), 'model', 'gc_p', 'unknown'));
    db.insert('guard_checks', row('gc_m2', new Date(t + 2).toISOString(), 'model', 'gc_p', 'repo.delete'));
    expect(finalVerdict(db, 'gc_p')).toMatchObject({ id: 'gc_m2', class: 'repo.delete' });
    expect(finalVerdict(db, 'gc_m1')).toBeNull();
  });
});

describe('the SDK-backed classifier and the abort signal', () => {
  it('an already aborted signal makes no call', async () => {
    const ac = new AbortController(); ac.abort();
    expect(await sdkClassifier({ model: 'demo-model' }).classify('$X', ac.signal)).toBeNull();
    expect(sdk.calls).toHaveLength(0);
  });

  it('the timeout of the step aborts the SDK query and the part stays unknown', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    sdk.hang = true;
    const p = modelStep({ class: 'unknown', parts: [part('$DEMO_CMD arg', 'unknown')], why: null }, { model: sdkClassifier({ model: 'demo-model' }), secrets: [] });
    await vi.advanceTimersByTimeAsync(10_000);
    const v = await p;
    expect(sdk.calls).toHaveLength(1);
    expect(sdk.calls[0].options.abortController.signal.aborted).toBe(true);
    expect(v!.parts[0]!.model).toMatchObject({ class: null, source: 'timeout' });
  });

  it('the query env drops AYA_ variables', async () => {
    process.env.AYA_DEMO_SECRET = 'demo-value';
    try {
      await sdkClassifier({ model: 'demo-model' }).classify('$X', new AbortController().signal);
      expect(sdk.calls[0].options.env.AYA_DEMO_SECRET).toBeUndefined();
    } finally { delete process.env.AYA_DEMO_SECRET; }
  });
});

describe('runtime wiring', () => {
  it('a stub replaces the SDK model, null turns the step off, and stale cache rows go at startup', () => {
    const { team } = makeTeam();
    const stubModel: ServiceClassifier = { model: 'stub-model', classify: async () => 'local' };
    expect((new Runtime(team, new ScriptRunner(), { guardModel: stubModel }) as any).guardModel()).toBe(stubModel);
    expect((new Runtime(team, new ScriptRunner(), { guardModel: null }) as any).guardModel()).toBeUndefined();
    expect((new Runtime(team, new ScriptRunner(), { serviceModel: 'demo-service-model' }) as any).guardModel().model).toBe('demo-service-model');
    const ins = (h: string, p: string, at: string) => team.db.run('INSERT INTO guard_model_cache (text_hash, parser_version, classes_version, prompt_version, class, model, at) VALUES (?,?,?,?,?,?,?)', h, p, CLASSES_VERSION, PROMPT_VERSION, 'local', 'm', at);
    ins('stale', 'old-parser', new Date().toISOString());
    ins('aged', PARSER_VERSION, new Date(Date.now() - 31 * 86_400_000).toISOString());
    ins('fresh', PARSER_VERSION, new Date().toISOString());
    new Runtime(team, new ScriptRunner(), { guardModel: null });
    expect(team.db.query('SELECT text_hash h FROM guard_model_cache')).toEqual([{ h: 'fresh' }]);
  });
});
