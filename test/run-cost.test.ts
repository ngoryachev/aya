import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Db, newId, openReadOnly } from '../src/db.js';
import { aggregateRunCost, formatRunCost, loadRuns, type RunCostRow } from '../src/run-cost.js';
import { usageOf } from '../src/sdk-runner.js';

const row = (o: Partial<RunCostRow>): RunCostRow => ({
  startedAt: '2026-12-01T10:00:00.000Z', costUsd: 1, turns: 1, agentId: 'a1', alias: 'Альфа', role: 'pm', resumed: false,
  inputTokens: null, outputTokens: null, cacheCreationTokens: null, cacheReadTokens: null, ...o,
});

describe('aggregateRunCost', () => {
  it('gives mean and median per day, role and agent', () => {
    const r = aggregateRunCost([
      row({ costUsd: 1, turns: 2 }), row({ costUsd: 2, turns: 4 }), row({ costUsd: 6, turns: 9 }),   // odd: median is the middle one
      row({ startedAt: '2026-12-02T23:59:00.000Z', costUsd: 1, turns: 1, agentId: 'a2', alias: 'Бета', role: 'developer' }),
      row({ startedAt: '2026-12-02T00:00:00.000Z', costUsd: 4, turns: 3, agentId: 'a2', alias: 'Бета', role: 'developer' }),   // even: the mean of the two
    ]);
    expect(r.total).toMatchObject({ runs: 5, cost: { mean: 14 / 5, median: 2 } });
    expect(r.byDay.map((g) => [g.key, g.runs, g.cost, g.turns])).toEqual([
      ['2026-12-01', 3, { mean: 3, median: 2 }, { mean: 5, median: 4 }],
      ['2026-12-02', 2, { mean: 2.5, median: 2.5 }, { mean: 2, median: 2 }],
    ]);
    expect(r.byRole.map((g) => [g.key, g.runs, g.cost.median])).toEqual([['developer', 2, 2.5], ['pm', 3, 2]]);
    expect(r.byAgent.map((g) => [g.key, g.runs, g.cost.mean])).toEqual([['Альфа', 3, 3], ['Бета', 2, 2.5]]);
  });

  it('counts tokens only where a run recorded them', () => {
    const r = aggregateRunCost([
      row({ costUsd: 3 }),
      row({ costUsd: 1, inputTokens: 10, outputTokens: 100, cacheCreationTokens: 1000, cacheReadTokens: 150_000 }),
      row({ costUsd: 2, inputTokens: 30, outputTokens: 300, cacheCreationTokens: 3000, cacheReadTokens: 160_000 }),
    ]);
    expect(r.total!.runs).toBe(3);
    expect(r.total!.withTokens).toBe(2);
    expect(r.total!.cost).toEqual({ mean: 2, median: 2 });
    expect(r.total!.tokens).toEqual({ input: { mean: 20, median: 20 }, output: { mean: 200, median: 200 }, cacheCreation: { mean: 2000, median: 2000 }, cacheRead: { mean: 155_000, median: 155_000 } });
    // no run with tokens: nothing to average, not zero
    expect(aggregateRunCost([row({})]).total!.tokens).toEqual({ input: null, output: null, cacheCreation: null, cacheRead: null });
  });

  it('splits fresh and resumed sessions', () => {
    const r = aggregateRunCost([row({ costUsd: 2 }), row({ costUsd: 0.5, resumed: true }), row({ costUsd: 0.25, resumed: true })]);
    expect(r.byKind.map((g) => [g.key, g.runs, g.cost.mean])).toEqual([['fresh session', 1, 2], ['resumed session', 2, 0.375]]);
  });

  it('keeps two agents of one alias apart', () => {
    const r = aggregateRunCost([row({ agentId: 'a1' }), row({ agentId: 'a2', role: 'developer' })]);
    expect(r.byAgent).toHaveLength(2);
    expect(new Set(r.byAgent.map((g) => g.key)).size).toBe(2);
  });

  it('is empty for no runs', () => {
    const r = aggregateRunCost([]);
    expect(r).toEqual({ total: null, byKind: [], byDay: [], byRole: [], byAgent: [] });
    expect(formatRunCost(r)).toBe('no finished runs');
  });

  it('prints only the sections asked for', () => {
    const text = formatRunCost(aggregateRunCost([row({ inputTokens: 5 })]), ['role']);
    expect(text).toContain('pm');
    expect(text).not.toContain('Альфа');
    expect(text).toContain('main-loop tokens');
  });
});

describe('loadRuns on a database file', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aya-run-cost-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  /** A database with one role and agent, runs in the working table and in the archive. Closed before it is read. */
  function seed(file: string, withRuns = true) {
    const db = new Db(file);
    db.raw.prepare("INSERT INTO roles (id, name, title, prompt) VALUES ('ro1', 'pm', 'PM', '')").run();
    db.raw.prepare("INSERT INTO agents (id, alias, role_id, project_id, node_id, status, created_at) VALUES ('ag1', 'Альфа', 'ro1', 'p1', 'n1', 'idle', '2026-12-01T00:00:00.000Z')").run();
    const run = (schema: string, status: string, startedAt: string, cost: number, tokens: number | null = null) => db.raw.prepare(`INSERT INTO ${schema}.agent_runs (id, agent_id, wakeup_id, status, cost_usd, turns, started_at, cache_read_tokens) VALUES (?, 'ag1', 'w', ?, ?, 2, ?, ?)`).run(newId('r'), status, cost, startedAt, tokens);
    if (withRuns) {
      run('main', 'done', '2026-12-20T10:00:00.000Z', 1, 150_000);
      run('main', 'failed', '2026-12-20T11:00:00.000Z', 9);
      run('main', 'aborted', '2026-12-20T12:00:00.000Z', 9);
      run('main', 'running', '2026-12-20T13:00:00.000Z', 9);
      run('archive', 'done', '2026-12-10T10:00:00.000Z', 3);
      run('archive', 'failed', '2026-12-10T11:00:00.000Z', 9);
    }
    db.raw.close();
  }

  it('reads finished runs of the working table and the archive, through a read-only connection', () => {
    const file = path.join(dir, 'aya.db'); seed(file);
    const { db, archive } = openReadOnly(file);
    try {
      expect(archive).toBe(true);
      const rows = loadRuns(db);
      expect(rows.map((r) => [r.startedAt.slice(0, 10), r.costUsd, r.cacheReadTokens])).toEqual([['2026-12-10', 3, null], ['2026-12-20', 1, 150_000]]);
      expect(rows.every((r) => r.alias === 'Альфа' && r.role === 'pm')).toBe(true);
      // the days filter
      expect(loadRuns(db, { days: 5, now: new Date('2026-12-23T00:00:00.000Z') }).map((r) => r.costUsd)).toEqual([1]);
      expect(loadRuns(db, { archive: false }).map((r) => r.costUsd)).toEqual([1]);
      const r = aggregateRunCost(rows);
      expect(r.total).toMatchObject({ runs: 2, withTokens: 1, cost: { mean: 2, median: 2 } });
      // neither the database nor the attached archive can be written through it
      expect(() => db.exec("DELETE FROM agent_runs")).toThrow(/readonly/i);
      expect(() => db.exec("DELETE FROM archive.agent_runs")).toThrow(/readonly/i);
    } finally { db.close(); }
  });

  it('counts the cost of a resumed turn, not the running total of its session', () => {
    const file = path.join(dir, 'aya.db'); seed(file, false);
    const db = new Db(file);
    const run = (schema: string, session: string | null, status: string, startedAt: string, cost: number) => db.raw.prepare(`INSERT INTO ${schema}.agent_runs (id, agent_id, wakeup_id, session_id, status, cost_usd, turns, started_at) VALUES (?, 'ag1', 'w', ?, ?, ?, 1, ?)`).run(newId('r'), session, status, cost, startedAt);
    // one session: the SDK reports 1.0, then 1.5, a failed turn at 1.7, then 2.5
    run('main', 's1', 'done', '2026-12-20T10:00:00.000Z', 1);
    run('main', 's1', 'done', '2026-12-20T10:01:00.000Z', 1.5);
    run('main', 's1', 'failed', '2026-12-20T10:02:00.000Z', 1.7);
    run('main', 's1', 'aborted', '2026-12-20T10:02:30.000Z', 0);   // a crash reports nothing: the total so far stays
    run('main', 's1', 'done', '2026-12-20T10:03:00.000Z', 2.5);
    // a session that started before the archive cut and went on after it
    run('archive', 's2', 'done', '2026-12-10T10:00:00.000Z', 2);
    run('main', 's2', 'done', '2026-12-10T10:01:00.000Z', 2.25);
    run('main', null, 'done', '2026-12-21T10:00:00.000Z', 3);   // no session recorded: its cost as it is
    db.raw.close();
    const { db: ro } = openReadOnly(file);
    try {
      const rows = loadRuns(ro);
      expect(rows.map((r) => [r.startedAt.slice(0, 16), +r.costUsd.toFixed(6), r.resumed])).toEqual([
        ['2026-12-10T10:00', 2, false], ['2026-12-10T10:01', 0.25, true],
        ['2026-12-20T10:00', 1, false], ['2026-12-20T10:01', 0.5, true], ['2026-12-20T10:03', 0.8, true],
        ['2026-12-21T10:00', 3, false],
      ]);
      // the days filter cuts after the totals are known: a resumed turn keeps its own cost; whole UTC days
      expect(loadRuns(ro, { days: 2, now: new Date('2026-12-21T01:00:00.000Z') }).map((r) => +r.costUsd.toFixed(6))).toEqual([1, 0.5, 0.8, 3]);
    } finally { ro.close(); }
  });

  it('gives nothing for a database without runs, and does not create a missing archive', () => {
    const file = path.join(dir, 'aya.db'); seed(file, false);
    fs.rmSync(path.join(dir, 'archive.db'), { force: true });
    const { db, archive } = openReadOnly(file);
    try {
      expect(archive).toBe(false);
      expect(loadRuns(db)).toEqual([]);
      expect(aggregateRunCost(loadRuns(db)).total).toBeNull();
    } finally { db.close(); }
    expect(fs.existsSync(path.join(dir, 'archive.db'))).toBe(false);
  });

  it('reads a database from before the token columns as runs without tokens', () => {
    const file = path.join(dir, 'aya.db'); seed(file);
    const raw = new Db(file).raw;
    for (const c of ['input_tokens', 'output_tokens', 'cache_creation_tokens', 'cache_read_tokens']) { raw.exec(`ALTER TABLE main.agent_runs DROP COLUMN ${c}`); raw.exec(`ALTER TABLE archive.agent_runs DROP COLUMN ${c}`); }
    raw.close();
    const { db } = openReadOnly(file);
    try {
      const rows = loadRuns(db);
      expect(rows).toHaveLength(2);
      expect(rows.every((r) => r.inputTokens === null && r.cacheReadTokens === null)).toBe(true);
    } finally { db.close(); }
  });

  it('refuses a database that does not exist, without creating it', () => {
    const file = path.join(dir, 'none', 'aya.db');
    expect(() => openReadOnly(file)).toThrow(/no database/);
    expect(fs.existsSync(path.join(dir, 'none'))).toBe(false);
  });
});

describe('usageOf', () => {
  it('reads the tokens of the result message and keeps a missing field empty', () => {
    expect(usageOf({ input_tokens: 5, output_tokens: 700, cache_creation_input_tokens: 1200, cache_read_input_tokens: 150_000 })).toEqual({ input: 5, output: 700, cacheCreation: 1200, cacheRead: 150_000 });
    expect(usageOf({ input_tokens: 5, cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 2000 } })).toEqual({ input: 5, output: null, cacheCreation: 2010, cacheRead: null });
    expect(usageOf({ input_tokens: 0 })).toEqual({ input: 0, output: null, cacheCreation: null, cacheRead: null });
    expect(usageOf(undefined)).toBeUndefined();
    expect(usageOf(null)).toBeUndefined();
  });
});
