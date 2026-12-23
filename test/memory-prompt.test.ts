import { describe, expect, it } from 'vitest';
import type { RunSpec } from '../src/runtime.js';
import { callTool, toolsFor } from '../src/tools.js';
import { plainAnswer } from './fakes.js';
import { goLive, memTeam, NONE } from './memory-fixture.js';

// every record here is invented
const sys = (m: ReturnType<typeof memTeam>, agentId = m.pm.id) => { const a = m.team.agent(agentId); return m.runtime.systemPrompt(a, m.team.role(a.roleId), m.project()); };

describe('compressed memory in the prompt', () => {
  it('a section without a live version is shown exactly as before; mode full is the same after compression', async () => {
    const m = memTeam();
    m.note('Выкладка по пятницам.', 'выкладка'); m.note('Чайники только белые.');
    m.note('Свои заметки ПМ.', null, 'agent', m.pm.id);
    const before = sys(m);
    // the rendering of before this change: the raw journal under its heading, the agent's last
    expect(before).toContain(`\n\n# Память проекта\n\n${m.project().memory}\n\n`);
    expect(before.endsWith(`\n\n# Твоя память\n\n${m.team.agent(m.pm.id).memory}`)).toBe(true);
    await goLive(m);
    await goLive(m, 'agent', m.pm.id);
    expect(sys(m)).not.toBe(before);
    m.db.setSetting('memory.mode', 'full');
    expect(sys(m)).toBe(before);
    expect(m.team.memory.tailBlock(m.team.agent(m.pm.id), m.project())).toBe('');
  });

  it('with a live version the system prompt does not change when an agent writes to memory', async () => {
    const m = memTeam();
    m.note('Запись до сжатия.');
    await goLive(m);
    const before = sys(m);
    const tool = toolsFor('pm', []).find((t) => t.name === 'memory_append')!;
    await callTool(tool, { team: m.team, agent: m.team.agent(m.pm.id) }, { scope: 'project', text: 'Новая запись после сжатия.' });
    expect(m.project().memory).toContain('Новая запись после сжатия.');
    expect(sys(m)).toBe(before);
    expect(before).not.toContain('Новая запись после сжатия.');
    expect(before).toContain('## Основное\n\n### Заметки (notes)\n\n- ');
  });

  it('the tail comes after the digest in the message of a new session, and not again in a resumed one', async () => {
    const m = memTeam();
    m.note('Запись до сжатия.');
    await goLive(m);
    m.note('Свежая запись про чайники.');
    const specs: RunSpec[] = [];
    m.runner.scripts.pm = (_w, _call, spec) => { specs.push(spec); };
    m.team.ownerNote(m.pm.id, 'Первое поручение');
    await m.runtime.settle();
    m.team.ownerNote(m.pm.id, 'Второе поручение');
    await m.runtime.settle();
    m.db.update('agents', m.pm.id, { sessionId: null });   // the next turn starts a new session
    m.team.ownerNote(m.pm.id, 'Третье поручение');
    await m.runtime.settle();
    expect(specs.map((s) => !!s.resume)).toEqual([false, true, false]);
    expect(specs[0]!.prompt).toMatch(/^# Новые записи памяти с последнего сжатия\n\n## Память проекта\n\n- \d{4}-\d{2}-\d{2}: Свежая запись про чайники\.\n\n---\n\n/);
    expect(specs[1]!.prompt).not.toContain('Свежая запись');
    const third = specs[2]!.prompt;
    expect(third.indexOf('# Твои последние ходы')).toBe(0);
    expect(third.indexOf('# Новые записи памяти с последнего сжатия')).toBeGreaterThan(0);
    expect(third.indexOf('Третье поручение')).toBeGreaterThan(third.indexOf('Свежая запись про чайники.'));
    expect(specs[2]!.systemPrompt).toBe(specs[0]!.systemPrompt);
    expect(specs[0]!.systemPrompt).not.toContain('Свежая запись');
  });

  it('the index marks a disputed topic; role memory and the owner\'s rules stay whole', async () => {
    const m = memTeam();
    m.team.setGlobalMemory('Правило владельца: писать коротко.');
    m.db.update('roles', m.team.agent(m.pm.id).roleId, { memory: '- 2026-01-01: память роли как есть' });
    m.note('Формат выгрузки: CSV.');
    await goLive(m, 'project', m.p.id, (input) => ({ topics: [{ slug: 'csv', title: 'Выгрузка', summary: 'Формат выгрузки', place: 'index', text: 'CSV.' }], consumed: input.tail.map((e) => ({ hash: e.hash, to: 'csv' })), ...NONE }));
    m.note('CSV с BOM или без — спорят.');
    m.model.answers.push((input) => ({ output: { ...plainAnswer(input, {}, 'csv'), topics: [{ slug: 'csv', text: 'CSV. BOM: спорно.' }], disputes: [{ topic: 'csv', question: 'Нужен ли BOM?', a: { text: 'С BOM.', source_ref: 'topic:csv' }, b: { text: 'Без BOM.', source_ref: `entry:${input.tail[0]!.hash}` } }] } }));
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
    const s = sys(m);
    expect(s).toContain('## Темы\n\n- csv: Выгрузка — Формат выгрузки (спорно)\n\nТему целиком читай memory_read, ищи memory_search.');
    expect(s).toContain('# Правила владельца для всех проектов\n\nПравило владельца: писать коротко.');
    expect(s).toContain('- 2026-01-01: память роли как есть');
    expect(s).not.toContain('CSV с BOM или без');
  });
});
