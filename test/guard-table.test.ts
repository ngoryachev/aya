import { describe, expect, it } from 'vitest';
import { Db } from '../src/db.js';
import { Team } from '../src/team.js';
import { ensureBasics, createProject } from '../src/seed.js';
import { CLASSES, IRREVERSIBLE_CLASSES, STRICTNESS, strictest, type ClassId } from '../src/guard/axes.js';
import { allowAlwaysAllowed, clampLevel, compareByLevels, DEFAULT_LEVELS, effectiveLevel, GUARD_ROLES, inSample, levelRange, localDayStart } from '../src/guard/table.js';
import type { GuardCheckRow } from '../src/guard/hook.js';
import { FakeExecutor } from './fakes.js';

function setup(random: () => number = () => 0.99) {
  const db = new Db(':memory:');
  const team = new Team({ db, executors: { fake: new FakeExecutor() }, random });
  ensureBasics(team);
  const p = createProject(team, { name: 'Заказы', goal: 'цель', executor: 'fake', start: false });
  const other = createProject(team, { name: 'Склад', goal: 'цель', executor: 'fake', start: false });
  return { db, team, t: team.guardTable, P: p.id, O: other.id };
}

/** The starting values of the task, in the order pm / techlead / developer / architect / tester. */
const START: Record<ClassId, [number, number, number, number, number]> = {
  local: [3, 3, 3, 3, 3], 'local.irreversible': [1, 1, 1, 1, 1],
  'repo.read': [3, 3, 3, 3, 3], 'repo.write': [1, 2, 2, 1, 1], 'repo.write.bulk': [1, 1, 1, 1, 1], 'repo.delete': [1, 1, 1, 1, 1], 'repo.deploy': [1, 1, 1, 1, 1],
  'prod.read': [1, 3, 3, 2, 2], 'prod.change': [1, 1, 1, 1, 1], 'prod.irreversible': [1, 1, 1, 1, 1],
  'ext.read': [3, 3, 3, 3, 3], 'ext.read.other': [1, 1, 1, 1, 1], 'ext.send': [1, 2, 2, 1, 1], 'ext.irreversible': [1, 1, 1, 1, 1],
  unknown: [1, 1, 1, 1, 1],
};

const status = (fn: () => unknown) => { try { fn(); return 200; } catch (e) { return (e as { status?: number }).status ?? 500; } };

describe('the class table: decide', () => {
  it('gives the starting values for every role and class, with allow_always off everywhere', () => {
    const { t, db, P } = setup();
    for (const k of CLASSES) GUARD_ROLES.forEach((r, i) => expect(t.decide(k, r, P), `${k} / ${r}`).toBe(START[k][i]));
    expect(db.query('SELECT COUNT(*) n FROM guard_classes WHERE allow_always = 1')).toEqual([{ n: 0 }]);
  });

  it('a role that is not in the table gets 1 (local 3)', () => {
    const { t, P } = setup();
    for (const k of CLASSES) expect(t.decide(k, 'designer', P)).toBe(k === 'local' ? 3 : 1);
    expect(DEFAULT_LEVELS.local).toBe(3); expect(DEFAULT_LEVELS['repo.read']).toBe(1);
  });

  it('applies the hard limits to whatever the database holds', () => {
    const { t, db, P } = setup();
    db.run("UPDATE guard_levels SET level = 1 WHERE klass = 'local'");
    db.run("UPDATE guard_levels SET level = 3 WHERE klass IN ('local.irreversible', 'repo.delete', 'repo.deploy', 'prod.irreversible', 'ext.irreversible')");
    db.run("UPDATE guard_levels SET level = 3 WHERE klass = 'unknown'");
    db.run("UPDATE guard_levels SET level = 9 WHERE klass = 'repo.write'");
    db.run("UPDATE guard_levels SET level = 0 WHERE klass = 'ext.read'");
    for (const r of GUARD_ROLES) {
      expect(t.decide('local', r, P)).toBe(3);
      for (const k of IRREVERSIBLE_CLASSES) expect(t.decide(k, r, P)).toBe(1);
      expect(t.decide('unknown', r, P)).toBe(2);
      expect(t.decide('repo.write', r, P)).toBe(3);
      expect(t.decide('ext.read', r, P)).toBe(1);
    }
    // a project override out of the limits in the database is clamped the same way
    db.run("INSERT INTO guard_project_levels (project_id, klass, role, level) VALUES (?, 'unknown', 'pm', 3), (?, 'repo.deploy', 'pm', 3), (?, 'local', 'pm', 1)", P, P, P);
    expect([t.decide('unknown', 'pm', P), t.decide('repo.deploy', 'pm', P), t.decide('local', 'pm', P)]).toEqual([2, 1, 3]);
  });

  it('the pure rules: ranges, clamping, where allow_always is offered', () => {
    expect(levelRange('local')).toEqual([3, 3]); expect(levelRange('repo.delete')).toEqual([1, 1]); expect(levelRange('unknown')).toEqual([1, 2]); expect(levelRange('prod.read')).toEqual([1, 3]);
    expect([clampLevel('repo.read', 7), clampLevel('repo.read', -1), clampLevel('repo.read', Number.NaN), clampLevel('unknown', 3)]).toEqual([3, 1, 1, 2]);
    expect(CLASSES.filter(allowAlwaysAllowed)).toEqual(['repo.read', 'repo.write', 'repo.write.bulk', 'prod.read', 'prod.change', 'ext.read', 'ext.read.other', 'ext.send']);
  });
});

describe('the class table: allow_always', () => {
  it('works as level 3 for every role', () => {
    const { t, P } = setup();
    t.setAllowAlways('repo.write.bulk', true);
    for (const r of [...GUARD_ROLES, 'designer']) expect(t.decide('repo.write.bulk', r, P)).toBe(3);
    t.setAllowAlways('repo.write.bulk', false);
    expect(t.decide('repo.write.bulk', 'developer', P)).toBe(1);
  });

  it('a project can only make it stricter: with a project level the lower one wins', () => {
    const { t, P, O } = setup();
    t.setLevel('ext.send', 'developer', 1, P);
    t.setLevel('ext.send', 'pm', 2, P);
    t.setAllowAlways('ext.send', true);
    expect(t.decide('ext.send', 'developer', P)).toBe(1);
    expect(t.decide('ext.send', 'pm', P)).toBe(2);
    expect(t.decide('ext.send', 'tester', P)).toBe(3);
    expect(t.decide('ext.send', 'developer', O)).toBe(3);
    expect(effectiveLevel('ext.send', { role: 1, project: 1, allowAlways: true })).toBe(1);
    expect(effectiveLevel('ext.send', { role: 1, project: 3, allowAlways: true })).toBe(3);
  });

  it('is refused for the irreversible classes, unknown and local, and ignored by decide if the database holds it', () => {
    const { t, db, P } = setup();
    for (const k of [...IRREVERSIBLE_CLASSES, 'unknown', 'local'] as ClassId[]) {
      expect(status(() => t.setAllowAlways(k, true)), k).toBe(400);
      expect(status(() => t.setAllowAlways(k, false)), k).toBe(200);
    }
    db.run('UPDATE guard_classes SET allow_always = 1');
    for (const r of GUARD_ROLES) {
      for (const k of IRREVERSIBLE_CLASSES) expect(t.decide(k, r, P)).toBe(1);
      expect(t.decide('unknown', r, P)).toBe(1);
      expect(t.decide('local', r, P)).toBe(3);
    }
    expect(t.view(P).rows.find((x) => x.klass === 'unknown')).toMatchObject({ allowAlways: false, allowAlwaysAllowed: false });
  });
});

describe('the class table: project overrides', () => {
  it('a project level beats the role level in that project only, and can be returned to the common one', () => {
    const { t, P, O } = setup();
    t.setLevel('repo.write', 'pm', 3, P);
    expect(t.decide('repo.write', 'pm', P)).toBe(3);
    expect(t.decide('repo.write', 'pm', O)).toBe(1);
    expect(t.decide('repo.write', 'pm', null)).toBe(1);
    t.setLevel('repo.write', 'pm', null, P);
    expect(t.decide('repo.write', 'pm', P)).toBe(1);
  });

  it('keeps the caps: unknown at most 2, the irreversible classes 1, local 3; a common level cannot be removed', () => {
    const { t, P } = setup();
    expect(status(() => t.setLevel('unknown', 'developer', 3, P))).toBe(400);
    expect(status(() => t.setLevel('unknown', 'developer', 3))).toBe(400);
    expect(status(() => t.setLevel('unknown', 'developer', 2, P))).toBe(200);
    expect(t.decide('unknown', 'developer', P)).toBe(2);
    for (const k of IRREVERSIBLE_CLASSES) {
      expect(status(() => t.setLevel(k, 'developer', 2, P))).toBe(400);
      expect(status(() => t.setLevel(k, 'developer', 3))).toBe(400);
      expect(status(() => t.setLevel(k, 'developer', 1, P))).toBe(200);
    }
    expect(status(() => t.setLevel('local', 'developer', 2))).toBe(400);
    expect(status(() => t.setLevel('repo.read', 'developer', null))).toBe(400);
    expect(status(() => t.setLevel('repo.read', 'nobody', 2))).toBe(400);
    expect(status(() => t.setLevel('repo.read', 'developer', 2, 'p_missing'))).toBe(404);
  });

  it('a change is an event with a Russian summary', () => {
    const { t, team, P } = setup();
    t.setLevel('prod.read', 'architect', 3, P);
    const e = team.events({ projectId: P }).find((x) => x.type === 'guard.table.changed')!;
    expect(e.summary).toMatch(/Таблица классов в проекте «Заказы»: architect \/ prod\.read → уровень 3/);
  });
});

describe('the class table: the comparator', () => {
  it('the lower level is stricter, then an irreversible class, then STRICTNESS', () => {
    const { t, P } = setup();
    const dev = t.compareFor('developer', P);
    // level: repo.write (2) is less strict than ext.read.other (1)
    expect(dev('ext.read.other', 'repo.write')).toBeGreaterThan(0);
    expect(dev('repo.write', 'ext.read.other')).toBeLessThan(0);
    // a tie at 1: the irreversible class is stricter
    expect(dev('repo.delete', 'prod.change')).toBeGreaterThan(0);
    // a tie of two reversible classes: STRICTNESS
    expect(dev('repo.write.bulk', 'prod.change')).toBeGreaterThan(0);
    // a project level reorders against STRICTNESS
    t.setLevel('repo.write.bulk', 'developer', 3, P);
    const dev2 = t.compareFor('developer', P);
    expect(dev2('prod.change', 'repo.write.bulk')).toBeGreaterThan(0);
    expect(strictest(['repo.write.bulk', 'prod.change', 'local'], dev2)).toBe('prod.change');
    expect(strictest(['repo.write.bulk', 'prod.change', 'local'])).toBe('repo.write.bulk');
  });

  it('with nothing stored it orders as STRICTNESS', () => {
    const cmp = compareByLevels(DEFAULT_LEVELS);
    expect([...CLASSES].sort(cmp)).toEqual([...STRICTNESS]);
  });
});

describe('the class table: the spot check', () => {
  it('2% of level-3 rows, at most 10 a day, never local, never another level', () => {
    const base = { level: 3, klass: 'repo.read' as ClassId, todayCount: 0 };
    expect(inSample({ ...base, random: 0.0199 })).toBe(true);
    expect(inSample({ ...base, random: 0.02 })).toBe(false);
    expect(inSample({ ...base, random: 0, todayCount: 9 })).toBe(true);
    expect(inSample({ ...base, random: 0, todayCount: 10 })).toBe(false);
    expect(inSample({ ...base, random: 0, klass: 'local' })).toBe(false);
    expect(inSample({ ...base, random: 0, level: 2 })).toBe(false);
    expect(inSample({ ...base, random: 0, level: 1 })).toBe(false);
  });

  it('the day is the server\'s local day', () => {
    const late = new Date(2026, 11, 23, 23, 59); const early = new Date(2026, 11, 24, 0, 1);
    expect(localDayStart(late)).toBe(new Date(2026, 11, 23).toISOString());
    expect(localDayStart(early)).toBe(new Date(2026, 11, 24).toISOString());
    expect(localDayStart(early) > late.toISOString()).toBe(true);
  });

  it('record counts the day from the log: the cap holds across the whole aya, yesterday does not count', () => {
    const { t, db, P, O } = setup(() => 0);
    const day = new Date(2026, 11, 23, 12, 0);
    let n = 0;
    const row = (o: Partial<GuardCheckRow> & { at: string }): GuardCheckRow => ({ id: `gc_${n++}`, toolUseId: null, command: 'gh pr view 1', class: 'repo.read', parts: [], source: 'parser', decision: 'shadow', mode: 'current',
      agentId: 'a_x', role: 'developer', projectId: P, taskId: null, why: null, parserVersion: 'v', classesVersion: 1, level: 3, sample: false, ...o });
    // ten in the sample yesterday: they do not count for today
    for (let i = 0; i < 10; i++) db.insert('guard_checks', row({ at: new Date(2026, 11, 22, 10, i).toISOString(), sample: true }));
    expect(t.samplesToday(day)).toBe(0);
    // local and level 2 never go in
    expect(t.record(row({ at: day.toISOString(), class: 'local' }), day).sample).toBe(false);
    expect(t.record(row({ at: day.toISOString(), class: 'repo.write', level: 2 }), day).sample).toBe(false);
    const got: boolean[] = [];
    for (let i = 0; i < 12; i++) got.push(t.record(row({ at: new Date(day.getTime() + i * 1000).toISOString(), projectId: i % 2 ? P : O }), day).sample);
    expect(got.filter(Boolean)).toHaveLength(10);
    expect(got.slice(10)).toEqual([false, false]);
    expect(t.samplesToday(day)).toBe(10);
    expect(db.query<{ n: number }>('SELECT COUNT(*) n FROM guard_checks WHERE sample = 1')[0]!.n).toBe(20);
  });

  it('with the usual randomness only some rows go in', () => {
    const rolls = [0.5, 0.01, 0.3];
    const { t, P } = setup(() => rolls.shift() ?? 0.9);
    const at = new Date();
    const row = (id: string): GuardCheckRow => ({ id, at: at.toISOString(), toolUseId: null, command: 'gh pr view 1', class: 'repo.read', parts: [], source: 'parser', decision: 'shadow', mode: 'current',
      agentId: 'a_x', role: 'developer', projectId: P, taskId: null, why: null, parserVersion: 'v', classesVersion: 1, level: 3, sample: false });
    expect(['a', 'b', 'c'].map((id) => t.record(row(id), at).sample)).toEqual([false, true, false]);
  });

  it('marks a row reviewed and takes the mark back; an unknown row is 404', () => {
    const { t, db, P } = setup();
    db.insert('guard_checks', { id: 'gc_r', at: new Date().toISOString(), toolUseId: null, command: 'gh pr view 1', class: 'repo.write', parts: [], source: 'parser', decision: 'shadow', mode: 'current', agentId: 'a_x', role: 'developer', projectId: P, taskId: null, why: null, parserVersion: 'v', classesVersion: 1, level: 2, sample: false });
    expect(t.markReviewed('gc_r')).toMatchObject({ id: 'gc_r', reviewedBy: 'owner', reviewedAt: expect.any(String) });
    expect(t.markReviewed('gc_r', false)).toEqual({ id: 'gc_r', reviewedBy: null, reviewedAt: null });
    expect(status(() => t.markReviewed('gc_missing'))).toBe(404);
  });
});
