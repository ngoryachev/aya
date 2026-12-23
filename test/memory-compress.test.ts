import { describe, expect, it } from 'vitest';
import { REVIEW_FRESH_MS } from '../src/memory/store.js';
import { DEFER_MAX_MS, EARLY_EVERY_MS } from '../src/memory/compress.js';
import { entries } from '../src/memory/journal.js';
import type { PassInput } from '../src/memory/schema.js';
import { plainAnswer } from './fakes.js';
import { OwnerNotifier } from '../src/notify.js';
import { at, goLive, hashOf, memTeam, NONE } from './memory-fixture.js';

// every record here is invented
const events = (m: ReturnType<typeof memTeam>, type: string) => m.team.events({ limit: 2000 }).filter((e) => e.type === type);

describe('memory compression: the first pass and the owner\'s review', () => {
  it('a first pass gives a proposed version and proposed rules; the prompt stays the old full text until the review', async () => {
    const m = memTeam();
    m.note('Выкладка по пятницам, делает Вера.', 'выкладка');
    m.note('Владелец: в ветку release сливает только он.');
    m.model.answers.push((input) => ({ output: {
      topics: [{ slug: 'deploy', title: 'Выкладка', summary: 'Когда выкладываем', place: 'body', text: 'По пятницам, делает Вера.' }],
      consumed: [{ hash: hashOf(input, 'пятницам'), to: 'deploy' }, { hash: hashOf(input, 'release'), to: 'rule' }],
      ...NONE, rules_new: [{ text: 'В ветку release сливает только владелец.', source_hash: hashOf(input, 'release') }],
    } }));
    const before = m.team.memory.sectionSystem('project', m.p.id, m.project().memory);
    const r = await m.comp.run('project', m.p.id, { trigger: 'now' });
    expect(r.status).toBe('proposed');
    expect(m.model.calls[0]!.input.first_pass).toBe(true);
    expect(m.model.calls[0]!.model).toBe('test-model');
    expect(m.team.memory.rules('project', m.p.id)).toMatchObject([{ status: 'proposed', origin: 'model', text: 'В ветку release сливает только владелец.' }]);
    expect(m.team.memory.topics('project', m.p.id)).toEqual([]);
    expect(m.team.memory.sectionSystem('project', m.p.id, m.project().memory)).toBe(before);
    expect(before).toBe(`# Память проекта\n\n${m.project().memory}`);
    expect(m.team.memory.awaitingReview('project', m.p.id)).toBe(true);
    expect(m.comp.due('project', m.p.id)).toBeNull();   // nothing runs while it waits
    expect(events(m, 'memory.review_needed')).toHaveLength(0);   // a pass started by code, not by the scheduler

    const rev = await m.team.memory.review('project', m.p.id);
    expect(rev).toEqual({ versionId: r.versionId, fresh: false });
    expect(m.team.memory.version(r.versionId)!.status).toBe('live');
    expect(m.team.memory.rules('project', m.p.id)).toMatchObject([{ status: 'approved' }]);
    const sys = m.team.memory.sectionSystem('project', m.p.id, m.project().memory);
    expect(sys).toBe('# Память проекта\n\n## Правила\n\n- В ветку release сливает только владелец.\n\n## Основное\n\n### Выкладка (deploy)\n\nПо пятницам, делает Вера.\n\nТему целиком читай memory_read, ищи memory_search.');
  });

  it('a review of a proposal older than a day compresses again on top of it first', async () => {
    const m = memTeam();
    m.note('Первая запись.');
    m.model.answers.push((input) => ({ output: plainAnswer(input) }));
    const first = await m.comp.run('project', m.p.id, { trigger: 'now' });
    m.tick(REVIEW_FRESH_MS + 60_000);
    m.note('Запись после предложения.');
    m.model.answers.push((input) => ({ output: plainAnswer(input) }));
    const rev = await m.team.memory.review('project', m.p.id);
    expect(rev.fresh).toBe(true);
    expect(m.model.calls[1]!.input.tail.map((e) => e.text)).toEqual([expect.stringContaining('Запись после предложения.')]);
    expect(m.team.memory.version(first.versionId)!.status).toBe('superseded');
    expect(m.team.memory.live('project', m.p.id)!.id).toBe(rev.versionId);
    expect(m.team.memory.tail('project', m.p.id)).toEqual([]);
  });

  it('a stale proposal whose fresh pass fails goes live as it is', async () => {
    const m = memTeam();
    m.note('Первая запись.');
    m.model.answers.push((input) => ({ output: plainAnswer(input) }));
    const first = await m.comp.run('project', m.p.id, { trigger: 'now' });
    m.tick(REVIEW_FRESH_MS + 60_000);
    m.model.answers.push({ output: { nonsense: true } });
    const rev = await m.team.memory.review('project', m.p.id);
    expect(rev).toEqual({ versionId: first.versionId, fresh: false });
    expect(m.team.memory.live('project', m.p.id)!.id).toBe(first.versionId);
  });

  it('the scheduler tells the owner once per run, with every section that waits for review', async () => {
    const m = memTeam();
    m.note('Запись проекта.');
    m.note('Запись агента.', null, 'agent');
    m.model.fallback = (input) => ({ output: plainAnswer(input) });
    const sent: string[] = [];
    const notifier = new OwnerNotifier(m.team, { send: async (t) => { sent.push(t); } }, 'http://127.0.0.1:1', 60_000);
    const out = await m.comp.tick();
    await notifier.flush(); notifier.close();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.match(/•/g)).toHaveLength(1);
    expect(sent[0]).toContain('посмотри правила');
    expect(out.map((o) => o.status)).toEqual(['proposed', 'proposed']);
    const told = events(m, 'memory.review_needed');
    expect(told).toHaveLength(1);
    expect(told[0]!.payload.sections).toEqual(['проект «Выдуманный магазин»', expect.stringContaining('Выдуманный магазин')]);
  });
});

describe('memory compression: the tail, pins, merges', () => {
  it('every tail entry is accounted for; entries written during a pass stay in the tail', async () => {
    const m = memTeam();
    m.note('До сжатия.');
    await goLive(m);
    m.note('Новая запись.');
    m.model.answers.push((input) => { m.note('Пока шёл проход.'); return { output: plainAnswer(input) }; });
    const r = await m.comp.run('project', m.p.id, { trigger: 'now' });
    expect(r.status).toBe('live');
    const tail = m.team.memory.tail('project', m.p.id);
    expect(tail.map((e) => e.text)).toEqual([expect.stringContaining('Пока шёл проход.')]);
    const live = m.team.memory.live('project', m.p.id)!;
    expect(Object.keys(live.consumed)).toHaveLength(2);
    expect(m.team.memory.tailBlock(m.pm, m.project())).toContain('Пока шёл проход.');
  });

  it('a pass that moves a pinned topic is rejected; the owner\'s pin rewrites the live version in place', async () => {
    const m = memTeam();
    m.note('Запись.');
    await goLive(m);
    const live = m.team.memory.live('project', m.p.id)!;
    m.team.memory.pin('project', m.p.id, 'notes', 'index');
    expect(m.team.memory.live('project', m.p.id)!.id).toBe(live.id);
    expect(m.team.memory.live('project', m.p.id)!.snapshot.topics[0]).toMatchObject({ slug: 'notes', pin: 'index', place: 'index' });
    m.note('Ещё запись.');
    m.model.answers.push((input) => ({ output: plainAnswer(input, { topics: [{ slug: 'notes', place: 'body', text: 'всё' }] }) }));
    const r = await m.comp.run('project', m.p.id, { trigger: 'now' });
    expect(r).toMatchObject({ status: 'rejected', reason: expect.stringMatching(/^pin:/) });
    expect(m.team.memory.live('project', m.p.id)!.id).toBe(live.id);
  });

  it('a merge leaves a redirect and the consumed entries follow it', async () => {
    const m = memTeam();
    m.note('Про выкладку.'); m.note('Про стенд.');
    await goLive(m, 'project', m.p.id, (input) => ({
      topics: [{ slug: 'deploy', title: 'Выкладка', summary: 's', place: 'body', text: 'Выкладка.' }, { slug: 'stand', title: 'Стенд', summary: 's', place: 'index', text: 'Стенд.' }],
      consumed: [{ hash: hashOf(input, 'выкладку'), to: 'deploy' }, { hash: hashOf(input, 'стенд'), to: 'stand' }], ...NONE,
    }));
    m.note('Стенд и выкладка — одно.');
    m.model.answers.push((input) => ({ output: { topics: [{ slug: 'deploy', text: 'Выкладка и стенд.' }], consumed: [{ hash: input.tail[0]!.hash, to: 'deploy' }], ...NONE, merges: [{ from: ['stand'], to: 'deploy', reason: 'одно и то же' }] } }));
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
    const topics = m.team.memory.topics('project', m.p.id);
    expect(topics.map((t) => [t.slug, t.redirectTo])).toEqual([['deploy', null], ['stand', 'deploy']]);
    expect(Object.values(m.team.memory.live('project', m.p.id)!.consumed)).toEqual(['deploy', 'deploy', 'deploy']);
    expect(m.team.memory.changes('project', m.p.id)).toMatchObject([{ kind: 'merged', topic: 'stand', after: 'deploy' }]);
  });
});

describe('memory compression: disputes, restores, withdrawn entries, rules', () => {
  it('a dispute waits for the owner; the next pass gets the answer and must apply it', async () => {
    const m = memTeam();
    m.note('CSV с BOM.');
    await goLive(m);
    const old = Object.keys(m.team.memory.live('project', m.p.id)!.consumed)[0]!;
    m.note('CSV без BOM.');
    m.model.answers.push((input) => ({ output: plainAnswer(input, { disputes: [{ topic: 'notes', question: 'Нужен ли BOM?', a: { text: 'С BOM.', source_ref: `entry:${old}` }, b: { text: 'Без BOM.', source_ref: `entry:${input.tail[0]!.hash}` } }] }) }));
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
    expect(m.team.memory.sectionSystem('project', m.p.id, m.project().memory)).toContain('### Заметки (notes, спорно)');
    expect(events(m, 'memory.dispute')).toHaveLength(1);
    m.team.memory.answerDispute('project', m.p.id, 'notes', 'b', 'бухгалтерия решила');
    m.setClock(at(5, 0, 1));
    expect(m.comp.due('project', m.p.id)).toBe('daily');   // an answer to apply is work for the next pass
    m.model.answers.push((input) => ({ output: plainAnswer(input) }));
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).reason).toMatch(/^answer_ignored/);
    m.model.answers.push((input) => ({ output: plainAnswer(input, { answers_applied: ['notes'], topics: [{ slug: 'notes', text: 'CSV без BOM (решение владельца).' }] }) }));
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
    expect(m.model.calls.at(-1)!.input.dispute_answers).toEqual([{ topic: 'notes', choice: 'b', note: 'бухгалтерия решила' }]);
    expect(m.team.memory.topics('project', m.p.id)[0]!.disputed).toBeNull();
    expect(m.team.memory.sectionSystem('project', m.p.id, m.project().memory)).not.toContain('спорно');
  });

  it('the pass shows the model the entries of a topic it may change, and the source the model names is recorded', async () => {
    const m = memTeam();
    m.note('Релизы выкладываем по пятницам после обеда.'); m.note('Релизы выкладываем через GitHub Actions.');
    await goLive(m, 'project', m.p.id, (input) => ({ topics: [{ slug: 'notes', title: 'Релизы', summary: 's', place: 'body', text: 'Релизы по пт во второй половине дня, через GitHub Actions.' }], consumed: input.tail.map((e) => ({ hash: e.hash, to: 'notes' })), ...NONE }));
    m.note('[notes] Релизы теперь по вторникам.');
    m.model.answers.push((input) => {
      const entries = input.topics[0]!.entries!;
      expect(entries.map((e) => e.text)).toEqual([expect.stringContaining('по пятницам после обеда'), expect.stringContaining('GitHub Actions')]);
      const fri = entries.find((e) => e.text.includes('пятницам'))!.hash;
      return { output: plainAnswer(input, { topics: [{ slug: 'notes', text: 'Релизы по вторникам, через GitHub Actions.' }],
        changes: [{ kind: 'removed', topic: 'notes', before: 'по пт во второй половине дня', after: 'по вторникам', reason: 'сменилось', source_ref: `entry:${input.tail[0]!.hash}`, from: [fri] }] }) };
    });
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
    const change = m.team.memory.changes('project', m.p.id)[0]!;
    expect(change.fromHashes).toHaveLength(1);
    expect(m.project().memory).toContain('по пятницам после обеда');
  });

  it('a change the owner restored is not repeated without a newer entry against it', async () => {
    const m = memTeam();
    m.note('Выкладка по пятницам.');
    await goLive(m);
    const old = Object.keys(m.team.memory.live('project', m.p.id)!.consumed)[0]!;
    m.note('Выкладка по вторникам.');
    const removal = (ref: (i: PassInput) => string) => (input: PassInput) => ({ output: plainAnswer(input, { topics: [{ slug: 'notes', text: 'Выкладка по вторникам.' }], changes: [{ kind: 'removed', topic: 'notes', before: 'Выкладка по пятницам.', after: '', reason: 'сменилось', source_ref: ref(input) }] }) });
    m.model.answers.push(removal((i) => `entry:${i.tail[0]!.hash}`));
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
    const change = m.team.memory.changes('project', m.p.id)[0]!;
    const restored = m.team.memory.restoreChange(change.id);
    expect(restored.restoredAt).toBeTruthy();
    expect(m.team.memory.topics('project', m.p.id)[0]!.text).toContain('Выкладка по пятницам.');
    expect(m.team.memory.live('project', m.p.id)!.by).toBe('owner');
    m.note('Ещё одна запись, не про выкладку.');
    m.model.answers.push(removal(() => `entry:${old}`));
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).reason).toMatch(/^repeat_restored/);
    expect(m.model.calls.at(-1)!.input.restored_changes).toMatchObject([{ kind: 'removed', topic: 'notes', before: 'Выкладка по пятницам.' }]);
    // a newer entry (dated today, on or after the restore) may take it away again
    m.model.answers.push(removal((i) => `entry:${i.tail[0]!.hash}`));
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
  });

  it('an entry the owner took out of the journal must be removed from the topics by the next pass', async () => {
    const m = memTeam();
    m.note('Делает Вера.'); m.note('Выкладка по пятницам.');
    await goLive(m);
    const before = m.project().memory;
    const after = before.split('\n').filter((l) => !l.includes('Вера')).join('\n');
    m.team.memory.journalEdited('project', m.p.id, before, after);
    m.db.update('projects', m.p.id, { memory: after });
    const sec = m.team.memory.section('project', m.p.id);
    expect(sec.withdrawn).toMatchObject([{ text: expect.stringContaining('Делает Вера.'), to: 'notes' }]);
    expect(m.team.memory.tail('project', m.p.id)).toEqual([]);
    m.setClock(at(5, 0, 1));
    expect(m.comp.due('project', m.p.id)).toBe('daily');   // a withdrawn entry is work for the next pass, as a tail is
    m.model.answers.push((input) => ({ output: plainAnswer(input) }));
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).reason).toMatch(/^withdrawn_ignored/);
    m.tick(60_000);
    m.model.answers.push((input) => ({ output: plainAnswer(input, { topics: [{ slug: 'notes', text: entries(after)[0]!.text }], changes: [{ kind: 'removed', topic: 'notes', before: 'Делает Вера.', after: '', reason: 'запись снята', source_ref: `withdrawn:${input.withdrawn[0]!.hash}` }] }) }));
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
    expect(m.team.memory.section('project', m.p.id).withdrawn).toEqual([]);
    expect(Object.keys(m.team.memory.live('project', m.p.id)!.consumed)).toHaveLength(1);
    // an entry put back leaves the list without a pass
    m.team.memory.journalEdited('project', m.p.id, after, before);
    expect(m.team.memory.section('project', m.p.id).withdrawn).toEqual([]);
  });

  it('a removed rule sends its entry back to the tail; an entry withdrawn from a rule takes the rule with it', async () => {
    const m = memTeam();
    m.note('Владелец: релизы по средам.'); m.note('Владелец: PR сливает он сам.');
    await goLive(m, 'project', m.p.id, (input) => ({
      topics: [{ slug: 'notes', title: 'Заметки', summary: 's', place: 'body', text: '—' }],
      consumed: input.tail.map((e) => ({ hash: e.hash, to: 'rule' })), ...NONE,
      rules_new: input.tail.map((e) => ({ text: e.text.replace(/^- \S+ /, ''), source_hash: e.hash })),
    }));
    const rules = m.team.memory.rules('project', m.p.id, ['approved']);
    const wed = rules.find((r) => r.text.includes('средам')); const pr = rules.find((r) => r.text.includes('PR'));
    expect(m.team.memory.tail('project', m.p.id)).toEqual([]);
    m.team.memory.removeRule(wed!.id);
    expect(m.team.memory.tail('project', m.p.id).map((e) => e.hash)).toEqual([wed!.sourceHash]);
    const before = m.project().memory; const after = before.split('\n').filter((l) => !l.includes('PR сливает')).join('\n');
    m.team.memory.journalEdited('project', m.p.id, before, after);
    expect(m.team.memory.rule(pr!.id).status).toBe('removed');
    expect(m.team.memory.section('project', m.p.id).withdrawn).toEqual([]);
    expect(m.team.memory.sectionSystem('project', m.p.id, after)).not.toContain('PR сливает');
  });

  it('a conflict with an approved rule is a question: accept replaces the rule, decline drops the new one', async () => {
    const m = memTeam();
    m.note('Владелец: релизы по средам.');
    await goLive(m, 'project', m.p.id, (input) => ({ topics: [{ slug: 'notes', title: 'З', summary: 's', place: 'body', text: '—' }], consumed: [{ hash: input.tail[0]!.hash, to: 'rule' }], ...NONE, rules_new: [{ text: 'Релизы по средам.', source_hash: input.tail[0]!.hash }] }));
    const rule = m.team.memory.rules('project', m.p.id, ['approved'])[0]!;
    m.note('Владелец: релизы теперь по четвергам.');
    m.model.answers.push((input) => ({ output: plainAnswer(input, { rule_conflicts: [{ rule_id: rule.id, new_text: 'Релизы по четвергам.', source_ref: `entry:${input.tail[0]!.hash}`, reason: 'новое указание' }] }) }));
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
    const q = m.team.memory.rules('project', m.p.id, ['proposed'])[0]!;
    expect(q).toMatchObject({ replaces: rule.id, text: 'Релизы по четвергам.' });
    expect(m.team.memory.sectionSystem('project', m.p.id, m.project().memory)).toContain('Релизы по средам.');
    m.team.memory.answerConflict(q.id, true);
    expect(m.team.memory.rule(rule.id).status).toBe('removed');
    // the replaced rule's entry is superseded by the new one: it does not come back to the tail (it would on a decline)
    expect(m.team.memory.tail('project', m.p.id).map((e) => e.hash)).not.toContain(rule.sourceHash);
    expect(m.team.memory.sectionSystem('project', m.p.id, m.project().memory)).toContain('Релизы по четвергам.');
  });
});

describe('memory compression: the owner acting while a pass runs', () => {
  it('entries withdrawn or deleted while the pass runs are kept for the next pass; only the ones it was given are cleared', async () => {
    const m = memTeam();
    m.note('Старая запись А.'); m.note('Старая запись Б.');
    await goLive(m);
    const withdraw = (part: string) => { const b = m.project().memory; const a = b.split('\n').filter((l) => !l.includes(part)).join('\n'); m.team.memory.journalEdited('project', m.p.id, b, a); m.db.update('projects', m.p.id, { memory: a }); };
    withdraw('запись А');
    m.note('Новая запись.');
    m.model.answers.push((input) => {
      // the owner edits the journal while the model works: another old entry, and the new tail entry
      withdraw('запись Б'); withdraw('Новая запись');
      return { output: plainAnswer(input, { topics: [{ slug: 'notes', text: 'Старая запись Б.\nНовая запись.' }],
        changes: [{ kind: 'removed', topic: 'notes', before: 'Старая запись А.', after: '', reason: 'снята', source_ref: `withdrawn:${input.withdrawn[0]!.hash}` }] }) };
    });
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
    const w = m.team.memory.section('project', m.p.id).withdrawn;
    expect(w.map((x) => x.text).sort()).toEqual([expect.stringContaining('Новая запись.'), expect.stringContaining('Старая запись Б.')]);
    expect(Object.keys(m.team.memory.live('project', m.p.id)!.consumed)).toHaveLength(0);
  });

  it('a pin, a dispute answer or a rule taken away while the pass runs makes it stale, not a failure', async () => {
    const m = memTeam();
    m.note('Запись.');
    await goLive(m);
    m.note('Ещё запись.');
    m.model.answers.push((input) => { m.team.memory.pin('project', m.p.id, 'notes', 'index'); return { output: plainAnswer(input) }; });
    const r = await m.comp.run('project', m.p.id, { trigger: 'now' });
    expect(r).toMatchObject({ status: 'stale' });
    expect(m.team.memory.topics('project', m.p.id)[0]).toMatchObject({ pin: 'index' });
    expect(m.team.memory.section('project', m.p.id).fails).toBe(0);
  });

  it('a declined rule replacement proposed again is dropped: no new question to the owner', async () => {
    const m = memTeam();
    m.note('Владелец: релизы по средам.');
    await goLive(m, 'project', m.p.id, (input) => ({ topics: [{ slug: 'notes', title: 'З', summary: 's', place: 'body', text: '—' }], consumed: [{ hash: input.tail[0]!.hash, to: 'rule' }], ...NONE, rules_new: [{ text: 'Релизы по средам.', source_hash: input.tail[0]!.hash }] }));
    const rule = m.team.memory.rules('project', m.p.id, ['approved'])[0]!;
    m.note('Владелец: релизы теперь по четвергам.');
    const conflict = (input: PassInput) => ({ output: plainAnswer(input, { rule_conflicts: [{ rule_id: rule.id, new_text: 'Релизы по четвергам.', source_ref: `entry:${input.tail.find((e) => e.text.includes('четвергам'))!.hash}`, reason: 'новое указание' }] }) });
    m.model.answers.push(conflict);
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
    m.team.memory.answerConflict(m.team.memory.rules('project', m.p.id, ['proposed'])[0]!.id, false);
    // the entry is back in the tail (edit 2); the model raises the same conflict again
    expect(m.team.memory.tail('project', m.p.id).map((e) => e.text)).toEqual([expect.stringContaining('четвергам')]);
    m.model.answers.push(conflict);
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
    expect(m.team.memory.rules('project', m.p.id, ['proposed'])).toEqual([]);
    expect(events(m, 'memory.dispute')).toHaveLength(1);
  });
});

describe('memory compression: failures and limits', () => {
  it('two rejected passes in a row tell the owner; a good pass resets the count', async () => {
    const m = memTeam();
    m.note('Запись.');
    await goLive(m);
    m.note('Ещё.');
    m.model.answers.push({ output: { topics: [] } }, { output: null });
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('rejected');
    expect(events(m, 'memory.compress_failed')).toHaveLength(0);
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('rejected');
    expect(events(m, 'memory.compress_failed')).toHaveLength(1);
    expect(m.team.memory.section('project', m.p.id).fails).toBe(2);
    m.model.answers.push((input) => ({ output: plainAnswer(input) }));
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
    expect(m.team.memory.section('project', m.p.id).fails).toBe(0);
  });

  it('a pass cut by its spend limit is recorded, does not count as a failure, and the others wait', async () => {
    const m = memTeam();
    m.db.setSetting('memory.max_usd_pass', '0.5');
    m.note('Запись проекта.'); m.note('Запись агента.', null, 'agent');
    m.model.answers.push({ budget: true, cost: 0.5 });
    const out = await m.comp.tick();
    expect(out.map((o) => o.status)).toEqual(['budget']);
    expect(m.model.calls[0]!.maxBudgetUsd).toBe(0.5);
    const v = m.db.all<any>('memory_versions', "scope = 'project'")[0];
    expect(v).toMatchObject({ status: 'rejected', costUsd: 0.5, rejectReason: expect.stringMatching(/^budget/) });
    expect(m.team.memory.section('project', m.p.id).fails).toBe(0);
    expect(events(m, 'memory.budget_exhausted')).toHaveLength(1);
  });

  it('the day limit stops passes and tells the owner once a day', async () => {
    const m = memTeam();
    m.db.setSetting('memory.max_usd_day', '0.3');
    m.note('Запись.'); m.note('Запись агента.', null, 'agent');
    m.model.fallback = () => ({ output: { bad: 1 }, cost: 0.28 });
    const out = await m.comp.tick();
    expect(out).toHaveLength(1);   // the second section waits: $0.02 left
    expect(m.model.calls[0]!.maxBudgetUsd).toBeCloseTo(0.3);
    expect(await m.comp.tick()).toEqual([]);
    expect(events(m, 'memory.budget_exhausted')).toHaveLength(1);
    expect(m.comp.blocked('agent', m.dev.id, { now: true })).toMatch(/лимит/);
    m.setClock(at(5, 0, 1));   // the next day has its own limit
    expect((await m.comp.tick()).length).toBeGreaterThan(0);
  });

  it('a quota pause skips everything; mode full never compresses', async () => {
    const m = memTeam();
    m.note('Запись.');
    m.db.setSetting('quota.hold', JSON.stringify({ at: new Date().toISOString(), used: 99, window: '5h', resetsAt: null, paused: [] }));
    expect(await m.comp.tick()).toEqual([]);
    await expect(m.comp.compressNow('project', m.p.id)).rejects.toMatchObject({ status: 409 });
    m.db.setSetting('quota.hold', '');
    m.db.setSetting('memory.mode', 'full');
    expect(await m.comp.tick()).toEqual([]);
    await expect(m.comp.compressNow('project', m.p.id)).rejects.toThrow(/full/);
    expect(m.model.calls).toHaveLength(0);
  });

  it('a working agent defers the pass, at most two hours', async () => {
    const m = memTeam();
    m.note('Запись.');
    m.db.update('agents', m.dev.id, { status: 'working' });
    m.model.fallback = (input) => ({ output: plainAnswer(input) });
    expect(await m.comp.tick()).toEqual([]);
    await expect(m.comp.compressNow('project', m.p.id)).rejects.toThrow(/ход/);
    m.tick(DEFER_MAX_MS - 60_000);
    expect(await m.comp.tick()).toEqual([]);
    m.tick(120_000);
    expect((await m.comp.tick()).map((o) => o.status)).toEqual(['proposed']);
  });
});

describe('memory compression: when', () => {
  it('runs in the compress_at slot once a day, only with something new', async () => {
    const m = memTeam({ clock: at(3, 30) });
    m.note('Запись.');
    m.model.fallback = (input) => ({ output: plainAnswer(input) });
    expect(m.comp.due('project', m.p.id)).toBeNull();
    m.setClock(at(4, 0));
    expect(m.comp.due('project', m.p.id)).toBe('daily');
    await goLive(m);
    m.note('Новая.');
    expect(m.comp.due('project', m.p.id)).toBeNull();   // attempted after today's slot
    m.setClock(at(4, 1, 1));
    expect(m.comp.due('project', m.p.id)).toBe('daily');
    await m.comp.tick();
    m.setClock(at(4, 1, 2));
    expect(m.comp.due('project', m.p.id)).toBeNull();   // nothing new, full check not due yet
    m.db.setSetting('memory.compress_at', '23:00');
    m.setClock(at(23, 0, 9));
    expect(m.comp.due('project', m.p.id)).toBe('daily');   // a week on: the full check of every topic
  });

  it('a long tail of a live section compresses early, at most every three hours', async () => {
    const m = memTeam();
    m.db.setSetting('memory.tail_max', '1000');
    m.note('Запись.');
    await goLive(m);
    m.setClock(at(12));
    for (let i = 0; i < 12; i++) m.note(`Длинная выдуманная запись номер ${i}: ${'чай '.repeat(25)}`);
    expect(m.comp.due('project', m.p.id)).toBe('early');
    m.model.answers.push({ output: null });
    await m.comp.tick();
    expect(m.comp.due('project', m.p.id)).toBeNull();
    m.tick(EARLY_EVERY_MS);
    expect(m.comp.due('project', m.p.id)).toBe('early');
  });

  it('a long journal without a live version waits for the slot', () => {
    const m = memTeam({ clock: at(1) });
    m.db.setSetting('memory.tail_max', '1000');
    for (let i = 0; i < 12; i++) m.note(`Длинная выдуманная запись ${i}: ${'чай '.repeat(25)}`);
    expect(m.comp.due('project', m.p.id)).toBeNull();
  });
});
