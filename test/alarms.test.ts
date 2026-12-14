import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeTeam } from './fakes.js';
import { callTool, toolsFor } from '../src/tools.js';
import { createProject } from '../src/seed.js';

const setup = () => {
  const c = makeTeam();
  const p = createProject(c.team, { name: 'Личное', goal: 'x', executor: 'fake', start: false, team: [{ alias: 'Маргарита', role: 'pm' }] });
  const margo = c.team.agentByAlias(p.id, 'Маргарита');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aya-sounds-'));
  fs.writeFileSync(path.join(dir, 'siren.wav'), 'x'); fs.writeFileSync(path.join(dir, 'gong.mp3'), 'x'); fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
  const rung: { sound: string; seconds: number; title: string; text: string }[] = [];
  c.team.alarms.dir = dir; c.team.alarms.ringer = async (r) => { rung.push(r); };
  const tool = (name: string) => (args: object) => callTool(toolsFor('pm', ['alarm_set', 'alarm_list', 'alarm_cancel']).find((t) => t.name === name)!, { team: c.team, agent: margo }, args);
  return { c, margo, dir, rung, tool };
};

describe('alarms', () => {
  it('ring by themselves at their minute, once, with the siren unless another sound is named', async () => {
    const { c, margo, dir, rung, tool } = setup();
    const at = new Date(Date.now() + 5 * 60_000); const when = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}T${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
    const r = await tool('alarm_set')({ when, title: 'Звонок: Daily', text: 'Meet' });
    expect(r.isError).toBe(false);
    expect(JSON.parse(r.text)).toMatchObject({ sound: 'siren.wav' });
    // the same alarm twice is one alarm
    expect(JSON.parse((await tool('alarm_set')({ when, title: 'Звонок: Daily' })).text).note).toContain('уже стоит');
    await tool('alarm_set')({ when, title: 'Звонок: Ретро', sound: 'gong', seconds: 5 });
    const list = JSON.parse((await tool('alarm_list')({})).text);
    expect(list.alarms.map((x: { title: string }) => x.title)).toEqual(['Звонок: Daily', 'Звонок: Ретро']);
    expect(list.sounds).toEqual(['gong.mp3', 'siren.wav']);

    c.team.alarms.tick(Date.now()); expect(rung).toHaveLength(0);
    c.team.alarms.tick(Date.parse(c.team.alarms.list(margo.id)[0]!.at) + 5_000);
    expect(rung).toEqual([
      { sound: path.join(dir, 'siren.wav'), seconds: 15, title: 'Звонок: Daily', text: 'Meet' },
      { sound: path.join(dir, 'gong.mp3'), seconds: 5, title: 'Звонок: Ретро', text: '' },
    ]);
    c.team.alarms.tick(Date.parse(at.toISOString()) + 60_000); expect(rung).toHaveLength(2);
    expect(c.team.alarms.list(margo.id)).toHaveLength(0);
  });

  it('are cancelled, are missed when their minute passed long ago, and a failed sound is told in the feed', async () => {
    const { c, margo, rung, tool } = setup();
    const soon = new Date(Date.now() + 60_000);
    const a = c.team.alarms.set(margo.id, { at: soon, title: 'Отменённый звонок' }).alarm;
    expect(JSON.parse((await tool('alarm_cancel')({ alarm_id: a.id })).text).status).toBe('cancelled');
    const b = c.team.alarms.set(margo.id, { at: soon, title: 'Пока сервис лежал' }).alarm;
    c.team.alarms.tick(soon.getTime() + 30 * 60_000);
    expect(c.team.db.get<{ status: string }>('alarms', b.id)!.status).toBe('missed');
    expect(rung).toHaveLength(0);

    c.team.alarms.ringer = async () => { throw new Error('нет звука'); };
    c.team.alarms.set(margo.id, { at: soon, title: 'Без звука' });
    c.team.alarms.tick(soon.getTime() + 1000); await new Promise((r) => setTimeout(r, 0));
    expect(c.team.events({ limit: 5 }).some((e) => e.type === 'gateway.error' && e.summary.includes('не прозвенел'))).toBe(true);

    expect((await tool('alarm_set')({ when: '2020-01-01T09:00', title: 'Прошлое' })).text).toContain('уже прошло');
    expect((await tool('alarm_set')({ when: '2099-01-01T09:00', title: 'Другой звук', sound: 'bell' })).text).toContain('звука «bell» нет');
    c.team.alarms.ringer = null;
    expect((await tool('alarm_set')({ when: '2099-01-01T09:00', title: 'Нет будильника' })).text).toContain('не подключён');
  });
});
