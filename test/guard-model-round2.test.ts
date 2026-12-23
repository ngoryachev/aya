import { afterEach, describe, expect, it, vi } from 'vitest';

// the SDK is replaced: `query` records its options; with `hang` it waits until its abort controller fires
const sdk = vi.hoisted(() => ({ calls: [] as any[], hang: false }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  createSdkMcpServer: (o: unknown) => ({ type: 'sdk', instance: o }),
  tool: (name: string) => ({ name }),
  query: (args: { prompt: unknown; options: any }) => {
    sdk.calls.push(args);
    const ac: AbortController = args.options.abortController;
    const hang = sdk.hang;
    return (async function* () {
      if (hang) await new Promise((_r, reject) => { ac.signal.addEventListener('abort', () => reject(new Error('aborted'))); });
      yield { type: 'result', subtype: 'success', result: '', structured_output: { class: 'local' }, session_id: 's1', total_cost_usd: 0, num_turns: 1 };
    })();
  },
}));

import { runArchive } from '../src/archive.js';
import { Db } from '../src/db.js';
import type { ClassId } from '../src/guard/axes.js';
import { EMPTY_HOSTS, type Part } from '../src/guard/classify.js';
import { finalVerdict, guardMode, shadowHook, type GuardCheckRow, type GuardRunCtx } from '../src/guard/hook.js';
import { dbModelCache, modelStep, sdkClassifier, type ServiceClassifier } from '../src/guard/model.js';
import { makeTeam } from './fakes.js';

const NULL_AXES = { action: null, place: null, reversibility: null, scope: null };
const unknownPart = (text: string): Part => ({ text, axes: { ...NULL_AXES }, class: 'unknown', why: `why ${text}` });
const input = (command: string, id: string) => ({ hook_event_name: 'PreToolUse', session_id: 's', transcript_path: '/tmp/x', cwd: '/opt/demo/wc', tool_name: 'Bash', tool_input: { command }, tool_use_id: id }) as any;

function ctxFor(db: Db, model: ServiceClassifier, parts: Part[], extra: Partial<GuardRunCtx> = {}): GuardRunCtx {
  return {
    agentId: 'a_demo', role: 'developer', projectId: 'p_demo', taskId: null, protectedBranches: ['main'], cwd: '/opt/demo/wc',
    secrets: [], mode: guardMode(db), hosts: EMPTY_HOSTS, record: (row) => { db.insert('guard_checks', row); }, branchOf: async () => 'feat',
    model, classify: async () => ({ class: 'unknown', parts, why: parts[0]?.why ?? null }), ...extra,
  };
}

afterEach(() => { vi.useRealTimers(); sdk.calls.length = 0; sdk.hang = false; });

describe('archive pairing with the default portion', () => {
  it('moves thousands of pairs (more than one portion) with no pair split and every row counted', async () => {
    const { db } = makeTeam();
    const NOW = Date.now(); const old = new Date(NOW - 31 * 86_400_000).toISOString(); const fresh = new Date(NOW - 86_400_000).toISOString();
    const row = (id: string, at: string, checkId: string | null) => ({ id, at, toolUseId: null, command: '$DEMO_CMD arg', class: 'unknown', parts: [], source: checkId ? 'model' : 'parser', checkId, decision: 'shadow', mode: 'current', agentId: 'a_demo', role: 'developer', projectId: 'p_demo', taskId: null, why: null, parserVersion: 'v', classesVersion: 1 });
    db.tx(() => {
      for (let i = 0; i < 2500; i++) {
        const id = `gc_p${String(i).padStart(5, '0')}`;
        db.insert('guard_checks', row(id, old, null));
        // the model row is younger than the boundary: it moves only because its parser row does
        db.insert('guard_checks', row(`gc_m${String(i).padStart(5, '0')}`, fresh, id));
      }
      db.insert('guard_checks', row('gc_pfresh', fresh, null));
      db.insert('guard_checks', row('gc_mfresh', fresh, 'gc_pfresh'));
    });
    const r = await runArchive(db, NOW);
    expect(r.guardChecks).toBe(5000);
    expect(db.query('SELECT id FROM main.guard_checks ORDER BY id')).toEqual([{ id: 'gc_mfresh' }, { id: 'gc_pfresh' }]);
    expect(db.query('SELECT COUNT(*) n FROM archive.guard_checks')).toEqual([{ n: 5000 }]);
    expect(finalVerdict(db, 'gc_p01234')).toMatchObject({ id: 'gc_m01234', source: 'model' });
    const again = await runArchive(db, NOW);
    expect(again.guardChecks).toBe(0);
  });
});

describe('SDK slot pool', () => {
  it('a call cut by the step timeout frees its slot: a queued call times out too, and a later call runs at once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    sdk.hang = true;
    const c = sdkClassifier({ model: 'demo-model', concurrency: 1 });
    const p = modelStep({ class: 'unknown', parts: [unknownPart('$DEMO_A arg'), unknownPart('$DEMO_B arg')], why: null }, { model: c, secrets: [] });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sdk.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5_000);
    const v = (await p)!;
    expect(v.parts.map((x) => x.model?.source)).toEqual(['timeout', 'timeout']);
    // the queued text may get the freed slot just before its own deadline; any query it started is aborted too
    expect(sdk.calls.length).toBeLessThanOrEqual(2);
    expect(sdk.calls.every((x) => x.options.abortController.signal.aborted)).toBe(true);
    const before = sdk.calls.length;
    sdk.hang = false;
    vi.useRealTimers();
    expect(await c.classify('$DEMO_C arg', new AbortController().signal)).toBe('local');
    expect(sdk.calls).toHaveLength(before + 1);
  });
});

describe('hook edges after the review fixes', () => {
  it('table mode with more than 8 distinct unknown texts asks 8 and logs the rest as skipped', async () => {
    const db = new Db(':memory:'); db.setSetting('guard', 'table');
    const texts: string[] = [];
    const model: ServiceClassifier = { model: 'stub-model', classify: async (t) => { texts.push(t); return 'repo.delete'; } };
    const parts = Array.from({ length: 10 }, (_, i) => unknownPart(`$DEMO_${i} arg`));
    expect(await shadowHook(ctxFor(db, model, parts, { modelCache: null }))(input('demo', 'toolu_m'), 'toolu_m', { signal: new AbortController().signal })).toEqual({ continue: true });
    expect(texts).toHaveLength(8);
    const m = db.all<GuardCheckRow>('guard_checks').find((r) => r.source === 'model')!;
    expect(m.parts.map((p) => p.model?.source)).toEqual([...Array(8).fill('model'), 'skipped', 'skipped']);
    expect(m.class).toBe('repo.delete');
  });

  it('table mode with a signal aborted before the hook runs returns at once and the model row still arrives', async () => {
    const db = new Db(':memory:'); db.setSetting('guard', 'table');
    let answer!: (c: ClassId) => void;
    const model: ServiceClassifier = { model: 'stub-model', classify: () => new Promise((r) => { answer = r; }) };
    const ac = new AbortController(); ac.abort();
    expect(await shadowHook(ctxFor(db, model, [unknownPart('$DEMO_X arg')], { modelCache: null }))(input('$DEMO_X arg', 'toolu_x'), 'toolu_x', { signal: ac.signal })).toEqual({ continue: true });
    expect(db.all<GuardCheckRow>('guard_checks')).toHaveLength(1);
    await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
    answer('prod.irreversible');
    await vi.waitFor(() => expect(db.all<GuardCheckRow>('guard_checks')).toHaveLength(2));
    const parser = db.all<GuardCheckRow>('guard_checks').find((r) => r.source === 'parser')!;
    expect(finalVerdict(db, parser.id)).toMatchObject({ source: 'model', class: 'prod.irreversible' });
  });

  it('a cache hit logs the model id stored with the cached answer', async () => {
    const db = new Db(':memory:'); db.setSetting('guard', 'table');
    const cache = dbModelCache(db);
    const first: ServiceClassifier = { model: 'demo-model-a', classify: async () => 'repo.deploy' };
    await modelStep({ class: 'unknown', parts: [unknownPart('$DEMO_D arg')], why: null }, { model: first, cache, secrets: [] });
    const second: ServiceClassifier = { model: 'demo-model-b', classify: async () => { throw new Error('must not be called'); } };
    await shadowHook(ctxFor(db, second, [unknownPart('$DEMO_D arg')], { modelCache: cache }))(input('$DEMO_D arg', 'toolu_d'), 'toolu_d', { signal: new AbortController().signal });
    const m = db.all<GuardCheckRow>('guard_checks').find((r) => r.source === 'model')!;
    expect(m.parts[0]!.model).toEqual({ class: 'repo.deploy', source: 'cache', modelId: 'demo-model-a' });
  });
});
