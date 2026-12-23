import { describe, expect, it } from 'vitest';
import { callTool, ROLE_TOOLS, toolsFor } from '../src/tools.js';
import { goLive, hashOf, memTeam, NONE } from './memory-fixture.js';

// every record here is invented
const use = async (m: ReturnType<typeof memTeam>, agentId: string, name: string, args: Record<string, unknown>) => {
  const a = m.team.agent(agentId);
  const tool = toolsFor(m.team.role(a.roleId).name, []).find((t) => t.name === name)!;
  return callTool(tool, { team: m.team, agent: a }, args);
};

async function seeded() {
  const m = memTeam();
  m.note('Выкладка на стенд по вторникам, делает Вера.'); m.note('Стенд: адрес в вики проекта.'); m.note('Идентификатор заказа — UUID v7.');
  await goLive(m, 'project', m.p.id, (input) => ({
    topics: [
      { slug: 'deploy', title: 'Выкладка', summary: 'Когда выкладываем', place: 'body', text: 'Выкладка на стенд по вторникам, делает Вера.' },
      { slug: 'stand', title: 'Стенд', summary: 'Где адрес стенда', place: 'index', text: 'Адрес стенда — в вики проекта.' },
      { slug: 'ids', title: 'Идентификаторы', summary: 'Формат идентификаторов', place: 'index', text: 'Идентификатор заказа — UUID v7.' },
    ],
    consumed: [{ hash: hashOf(input, 'вторникам'), to: 'deploy' }, { hash: hashOf(input, 'вики'), to: 'stand' }, { hash: hashOf(input, 'UUID'), to: 'ids' }], ...NONE,
  }));
  m.note('Стенд переехал, адрес у Веры.');
  m.model.answers.push((input) => ({ output: {
    topics: [{ slug: 'deploy', text: 'Выкладка на стенд по вторникам, делает Вера. Адрес стенда — у Веры.' }, { slug: 'ids', text: 'Идентификатор заказа — UUID v7.\n\nСпорно: длина.' }],
    consumed: [{ hash: input.tail[0]!.hash, to: 'deploy' }], ...NONE,
    merges: [{ from: ['stand'], to: 'deploy', reason: 'стенд — часть выкладки' }],
    disputes: [{ topic: 'ids', question: 'Какой длины идентификатор?', a: { text: '36 знаков.', source_ref: 'topic:ids' }, b: { text: '22 знака.', source_ref: 'topic:deploy' } }],
  } }));
  expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
  return m;
}

describe('memory tools', () => {
  it('are common tools of every built-in role', () => {
    for (const r of Object.keys(ROLE_TOOLS)) expect(ROLE_TOOLS[r], r).toEqual(expect.arrayContaining(['memory_append', 'memory_read', 'memory_search']));
  });

  it('memory_read follows a redirect, shows both versions of a disputed topic, says when nothing is compressed yet', async () => {
    const m = await seeded();
    const moved = await use(m, m.dev.id, 'memory_read', { slug: 'stand' });
    expect(moved.isError).toBe(false);
    expect(moved.text).toContain('Тема stand слита в тему deploy.');
    expect(moved.text).toContain('# Выкладка (deploy)');
    expect(moved.text).toContain('Адрес стенда — у Веры.');
    const disputed = await use(m, m.dev.id, 'memory_read', { slug: 'ids' });
    expect(disputed.text).toContain('Спорно: Какой длины идентификатор?');
    expect(disputed.text).toContain('Версия A: 36 знаков.');
    expect(disputed.text).toContain('Версия B: 22 знака.');
    expect((await use(m, m.dev.id, 'memory_read', { slug: 'nothing' })).text).toContain('Темы «nothing» нет');
    // the agent's own memory has no live version: nothing compressed there
    expect((await use(m, m.dev.id, 'memory_read', { slug: 'deploy', scope: 'agent' })).text).toContain('показана в начале твоего промпта целиком');
    expect(m.team.events().some((e) => e.type === 'agent.tool' && e.payload.tool === 'memory_read')).toBe(true);
  });

  it('memory_search finds Cyrillic words in topics and tail entries, in any case, of this project and this agent only', async () => {
    const m = await seeded();
    m.note('Чайники упаковываем в КАРТОН.');
    m.note('Личная заметка: картон берём у Веры.', null, 'agent', m.dev.id);
    const other = m.team.agentsByRole(m.p.id, 'developer')[1]!;
    m.team.appendMemory('agent', other.id, 'Чужой картон, не для Даши.', { kind: 'agent', id: other.id });
    const r = await use(m, m.dev.id, 'memory_search', { query: 'картон' });
    expect(r.text).toContain('проект, новая запись');
    expect(r.text).toContain('«КАРТОН»');
    expect(r.text).toContain('твоя, новая запись');
    expect(r.text).not.toContain('Чужой');
    const topic = await use(m, m.dev.id, 'memory_search', { query: 'вторникам Вера' });
    expect(topic.text).toContain('проект, тема deploy «Выкладка»');
    expect((await use(m, m.dev.id, 'memory_search', { query: 'картон', scope: 'project' })).text).not.toContain('твоя');
    const any = await use(m, m.dev.id, 'memory_search', { query: 'картон марсоход' });
    expect(any.text).toMatch(/^Записей со всеми словами нет/);
    expect((await use(m, m.dev.id, 'memory_search', { query: 'марсоход' })).text).toBe('Ничего не найдено.');
    expect((await use(m, m.dev.id, 'memory_search', { query: '"кавычки" OR NEAR(' })).isError).toBe(false);
  });

  it('memory_search returns at most 20 hits and reads the journal of a section that is not compressed', async () => {
    const m = memTeam();
    for (let i = 0; i < 30; i++) m.note(`Чайник номер ${i} выдуман.`);
    const tool = toolsFor('developer', []).find((t) => t.name === 'memory_search')!;
    const hits = m.team.memory.search(m.team.agent(m.dev.id), 'чайник');
    expect(hits.hits).toHaveLength(20);
    expect(hits.hits.every((h) => h.kind === 'tail')).toBe(true);
    expect((await callTool(tool, { team: m.team, agent: m.team.agent(m.dev.id) }, { query: 'чайник' })).text.split('\n')).toHaveLength(20);
  });
});
