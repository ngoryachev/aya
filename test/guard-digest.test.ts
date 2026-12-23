import { afterEach, describe, expect, it, vi } from 'vitest';
import { gateFixture } from './guard-fixture.js';
import { DIGEST_LAST } from '../src/guard/digest.js';
import type { Wakeup } from '../src/types.js';

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

/** A local time on the fixture's day (the digest's time is the server's local time). */
const local = (h: number, m = 0) => new Date(2026, 11, 23, h, m);

describe('the guard\'s daily digest for the PM', () => {
  async function day(mode: 'table' | 'current') {
    const f = gateFixture(mode);
    vi.setSystemTime(local(9));
    f.classes.set('fetch-remote', 'repo.read'); f.classes.set('publish-branch feat', 'repo.write'); f.classes.set('drop-branch old', 'repo.delete');
    f.classes.set('$DEMO_CMD a', 'unknown'); f.classes.set('$DEMO_CMD b', 'unknown');
    // the model makes one unknown command prod.irreversible: it counts as unknown by its parser row, but not as unknown in the end
    f.opinion.model = { model: 'stub-model', classify: async (t) => (t.endsWith('a') ? 'prod.irreversible' : null) };
    for (const cmd of ['fetch-remote', 'fetch-remote', 'publish-branch feat', 'drop-branch old', 'sync-cache --all', '$DEMO_CMD a', '$DEMO_CMD b']) await f.run(cmd);
    // the model's answer comes later in `current`
    await vi.waitFor(() => expect(f.db.query("SELECT 1 FROM guard_checks WHERE source = 'model'")).toHaveLength(2));
    return f;
  }
  const pmWakes = (f: ReturnType<typeof gateFixture>) => f.db.all<Wakeup>('wakeups', "agent_id = ? AND reason = 'guard_digest' ORDER BY created_at", f.team.pm(f.p.id)!.id);

  it('counts by the parser rows, unknown and would-be stops by the final word (current)', async () => {
    const f = await day('current');
    const text = f.team.guardDigest.text(f.p.id, local(0).toISOString(), local(23).toISOString())!;
    expect(text).toContain('Команд агентов в рабочих копиях: 7.');
    expect(text).toMatch(/По классам \(по разбору парсера\): .*unknown 2/);
    expect(text).toContain('repo.read 2');
    expect(text).not.toContain('repo.read 3');
    expect(text).toContain('Класс не определён в итоге: 1.');
    expect(text.split('\n').find((l) => l.startsWith('По классам'))).not.toContain('prod.irreversible');
    // level 1 for a developer: repo.delete, repo.write.bulk, the unknown left as it was and the one the model tightened
    expect(text).toContain('Таблица остановила бы (уровень 1): 4 (prod.irreversible 1, repo.delete 1, unknown 1, repo.write.bulk 1)');
    expect(text).toContain('режим current');
    expect(text).not.toContain('Открытых карточек');
  });

  it('in table mode also the rows waiting for review and the open cards', async () => {
    const f = await day('table');
    const text = f.team.guardDigest.text(f.p.id, local(0).toISOString(), local(23).toISOString())!;
    expect(text).toContain('Уровень 1 в итоге (режим table: остановлены до выполнения, если не было разрешения): 4');
    expect(text).toContain('Ждут проверки владельцем (уровень 2): 1.');
    expect(text).toContain('Открытых карточек: 4.');
  });

  it('wakes each PM once a day, at or after the set time; nothing for an empty project; no model call', async () => {
    const f = await day('table');
    const empty = (await import('../src/seed.js')).createProject(f.team, { name: 'Пустой', goal: 'цель', executor: 'fake', start: false });
    f.team.guardDigest.setAt('18:30');
    expect(f.team.guardDigest.tick(local(18, 29))).toBe(0);
    expect(f.team.guardDigest.tick(local(18, 30))).toBe(1);
    expect(f.team.guardDigest.tick(local(18, 45))).toBe(0);
    const [w, ...more] = pmWakes(f);
    expect(more).toHaveLength(0);
    expect(w!.payload).toMatchObject({ day: '2026-12-23' });
    expect(f.runtime.wakePrompt(w!)).toContain('Сводка связиста по проекту за день (2026-12-23)');
    expect(f.db.all('wakeups', "agent_id = ? AND reason = 'guard_digest'", f.team.pm(empty.id)!.id)).toHaveLength(0);
    // the next day: since the last digest only
    vi.setSystemTime(local(18, 40));
    expect(f.db.setting(DIGEST_LAST)).toBe(local(18, 30).toISOString());
    const nextDay = new Date(2026, 11, 24, 18, 31);
    expect(f.team.guardDigest.tick(nextDay)).toBe(1);
    expect(pmWakes(f).at(-1)!.payload).toMatchObject({ day: '2026-12-24' });
  });

  it('goes out once a day even if its time is moved later the same day', async () => {
    const f = await day('current');
    f.team.guardDigest.setAt('18:00');
    expect(f.team.guardDigest.tick(local(18, 5))).toBe(1);
    // the first wake is no longer queued, so the dedupe key would not stop a second one
    f.db.run("UPDATE wakeups SET status = 'done' WHERE reason = 'guard_digest'");
    f.team.guardDigest.setAt('21:00');
    expect(f.team.guardDigest.tick(local(21, 1))).toBe(0);
    // the next day it is due again (nothing new happened since, so nobody is woken, but the day moves on)
    f.team.guardDigest.tick(new Date(2026, 11, 24, 21, 1));
    expect(f.db.setting('guard.digest_day')).toBe('2026-12-24');
  });

  it('the time is HH:MM; null brings back the default', () => {
    const f = gateFixture();
    expect(f.team.guardDigest.at()).toBe('19:00');
    expect(() => f.team.guardDigest.setAt('25:00')).toThrow(/ЧЧ:ММ/);
    f.team.guardDigest.setAt('07:15'); expect(f.team.guardDigest.at()).toBe('07:15');
    f.team.guardDigest.setAt(null); expect(f.team.guardDigest.at()).toBe('19:00');
  });
});
