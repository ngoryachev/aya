import { describe, expect, it } from 'vitest';
import { REVIEW_FRESH_MS } from '../src/memory/store.js';
import type { PassInput } from '../src/memory/schema.js';
import { callTool, toolsFor } from '../src/tools.js';
import { plainAnswer } from './fakes.js';
import { goLive, memTeam, NONE } from './memory-fixture.js';

// Edge cases of compressed memory found in the test phase. Every record here is invented.

describe('memory compression: edge cases', () => {
  it('an entry the owner withdraws after restoring a change made from it can still be taken out by the next pass', async () => {
    const m = memTeam();
    m.note('Выкладка по пятницам.');
    await goLive(m);
    m.note('Выкладка по вторникам.');
    // the pass removes the old fact because of the newer entry
    m.model.answers.push((input: PassInput) => ({ output: plainAnswer(input, {
      topics: [{ slug: 'notes', text: 'Выкладка по вторникам.' }],
      changes: [{ kind: 'removed', topic: 'notes', before: 'Выкладка по пятницам.', after: '', reason: 'сменилось', source_ref: `entry:${input.tail[0]!.hash}` }],
    }) }));
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
    // the owner puts the old fact back ...
    m.team.memory.restoreChange(m.team.memory.changes('project', m.p.id)[0]!.id);
    expect(m.team.memory.topics('project', m.p.id)[0]!.text).toContain('Выкладка по пятницам.');
    // ... and later takes the entry it came from out of the journal
    const before = m.project().memory;
    const after = before.split('\n').filter((l) => !l.includes('пятницам')).join('\n');
    m.team.memory.journalEdited('project', m.p.id, before, after);
    m.db.update('projects', m.p.id, { memory: after });
    expect(m.team.memory.section('project', m.p.id).withdrawn).toHaveLength(1);

    // the pass does exactly what withdrawn_ignored asks for: removes the text with source_ref withdrawn:<hash>
    m.model.answers.push((input: PassInput) => ({ output: plainAnswer(input, {
      topics: [{ slug: 'notes', text: 'Выкладка по вторникам.' }],
      changes: [{ kind: 'removed', topic: 'notes', before: 'Выкладка по пятницам.', after: '', reason: 'запись снята владельцем', source_ref: `withdrawn:${input.withdrawn[0]!.hash}` }],
    }) }));
    const r = await m.comp.run('project', m.p.id, { trigger: 'now' });
    // a withdrawal by the owner after the restore is the owner's own newer word: it must not be blocked by repeat_restored,
    // otherwise no answer passes (without the change: withdrawn_ignored; with it: repeat_restored)
    expect(r.reason ?? '').not.toMatch(/^repeat_restored/);
    expect(r.status).toBe('live');
  });

  it('a rule the owner removed and the model proposes again does not make its entry vanish from memory', async () => {
    const m = memTeam();
    m.note('Владелец: релизы по средам.');
    await goLive(m, 'project', m.p.id, (input) => ({
      topics: [{ slug: 'notes', title: 'Заметки', summary: 's', place: 'body', text: '—' }],
      consumed: [{ hash: input.tail[0]!.hash, to: 'rule' }], ...NONE,
      rules_new: [{ text: 'Релизы по средам.', source_hash: input.tail[0]!.hash }],
    }));
    const rule = m.team.memory.rules('project', m.p.id, ['approved'])[0]!;
    m.team.memory.removeRule(rule.id);
    // the entry is back in the tail: the agents see it in a new session
    expect(m.team.memory.tail('project', m.p.id).map((e) => e.hash)).toEqual([rule.sourceHash]);
    // the model turns it into the same rule again
    m.model.answers.push((input: PassInput) => ({ output: {
      topics: [{ slug: 'notes' }], consumed: [{ hash: input.tail[0]!.hash, to: 'rule' }], ...NONE,
      rules_new: [{ text: 'Релизы по средам.', source_hash: input.tail[0]!.hash }],
    } }));
    const r = await m.comp.run('project', m.p.id, { trigger: 'now' });
    const sys = m.team.memory.sectionSystem('project', m.p.id, m.project().memory);
    const tail = m.team.memory.tail('project', m.p.id).map((e) => e.text).join('\n');
    // either the pass is rejected, or the fact is still somewhere an agent sees it (rules, topics or the tail)
    if (r.status === 'live') expect(`${sys}\n${tail}`).toContain('средам');
    else expect(r.status).toBe('rejected');
  });

  it('the pass a review starts for an old proposal honours the quota pause', async () => {
    const m = memTeam();
    m.note('Первая запись.');
    m.model.answers.push((input) => ({ output: plainAnswer(input) }));
    await m.comp.run('project', m.p.id, { trigger: 'now' });
    m.tick(REVIEW_FRESH_MS + 60_000);
    m.note('Запись после предложения.');
    m.db.setSetting('quota.hold', JSON.stringify({ at: new Date().toISOString(), used: 99, window: '5h', resetsAt: null, paused: [] }));
    m.model.fallback = (input) => ({ output: plainAnswer(input) });
    await m.team.memory.review('project', m.p.id);
    expect(m.model.calls).toHaveLength(1);   // no model call during a quota pause
  });

  it('memory_search does not fail on a query of punctuation only, or with FTS5 operators in it', async () => {
    const m = memTeam();
    m.note('Выкладка по пятницам, делает Вера.');
    await goLive(m);
    const a = m.team.agent(m.dev.id);
    const tool = toolsFor(m.team.role(a.roleId).name, []).find((t) => t.name === 'memory_search')!;
    for (const query of ['?', '—', '"', 'NEAR(Вера', 'Вера* OR', '( ) :', 'выкладка -вера']) {
      const out = await callTool(tool, { team: m.team, agent: a }, { query });
      expect(out.text, query).not.toMatch(/error|ошибк/i);
    }
    expect((await callTool(tool, { team: m.team, agent: a }, { query: 'Вера' })).text).toContain('Вера');
  });

  it('the tail of both sections goes into a new session, under one heading, project first', async () => {
    const m = memTeam();
    m.note('Запись проекта.');
    m.note('Запись агента.', null, 'agent');
    await goLive(m, 'project');
    await goLive(m, 'agent');
    m.note('Новая запись проекта.');
    m.note('Новая запись агента.', null, 'agent');
    const block = m.team.memory.tailBlock(m.team.agent(m.dev.id), m.project());
    expect(block.startsWith('# Новые записи памяти с последнего сжатия\n\n## Память проекта\n\n')).toBe(true);
    expect(block.indexOf('Новая запись проекта.')).toBeLessThan(block.indexOf('## Твоя память'));
    expect(block).toContain('Новая запись агента.');
    expect(block).not.toContain('Запись проекта.\n');   // consumed entries are not repeated
    // the system prompt of a compressed section does not carry the tail
    expect(m.team.memory.sectionSystem('project', m.p.id, m.project().memory)).not.toContain('Новая запись проекта.');
    // in mode full there is no tail block and the journal is in the system prompt whole
    m.db.setSetting('memory.mode', 'full');
    expect(m.team.memory.tailBlock(m.team.agent(m.dev.id), m.project())).toBe('');
    expect(m.team.memory.sectionSystem('project', m.p.id, m.project().memory)).toBe(`# Память проекта\n\n${m.project().memory}`);
  });
  it('a rule the owner removed and proposed again is rejected as consumed_target, and the entry stays in the tail', async () => {
    const m = memTeam();
    m.note('Владелец: релизы по средам.');
    await goLive(m, 'project', m.p.id, (input) => ({
      topics: [{ slug: 'notes', title: 'Заметки', summary: 's', place: 'body', text: '—' }],
      consumed: [{ hash: input.tail[0]!.hash, to: 'rule' }], ...NONE,
      rules_new: [{ text: 'Релизы по средам.', source_hash: input.tail[0]!.hash }],
    }));
    const rule = m.team.memory.rules('project', m.p.id, ['approved'])[0]!;
    m.team.memory.removeRule(rule.id);
    m.model.answers.push((input: PassInput) => ({ output: {
      topics: [{ slug: 'notes' }], consumed: [{ hash: input.tail[0]!.hash, to: 'rule' }], ...NONE,
      rules_new: [{ text: '  релизы   по СРЕДАМ. ', source_hash: input.tail[0]!.hash }],
    } }));
    const r = await m.comp.run('project', m.p.id, { trigger: 'now' });
    expect(r.status).toBe('rejected');
    expect(r.reason ?? '').toMatch(/^consumed_target/);
    expect(m.team.memory.rules('project', m.p.id, ['approved', 'proposed'])).toHaveLength(0);
    expect(m.team.memory.tail('project', m.p.id).map((e) => e.hash)).toEqual([rule.sourceHash]);
    // the same entry put into a topic instead is accepted
    m.model.answers.push((input: PassInput) => ({ output: {
      topics: [{ slug: 'notes', text: 'Релизы по средам.' }], consumed: [{ hash: input.tail[0]!.hash, to: 'notes' }], ...NONE,
    } }));
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
    expect(m.team.memory.tail('project', m.p.id)).toHaveLength(0);
  });

  it('a rule removed earlier but re-added by the owner still counts as a rule target', async () => {
    const m = memTeam();
    m.note('Владелец: релизы по средам.');
    await goLive(m, 'project', m.p.id, (input) => ({
      topics: [{ slug: 'notes', title: 'Заметки', summary: 's', place: 'body', text: '—' }],
      consumed: [{ hash: input.tail[0]!.hash, to: 'rule' }], ...NONE,
      rules_new: [{ text: 'Релизы по средам.', source_hash: input.tail[0]!.hash }],
    }));
    const rule = m.team.memory.rules('project', m.p.id, ['approved'])[0]!;
    m.team.memory.removeRule(rule.id);
    m.team.memory.addRule('project', m.p.id, 'Релизы по средам.');
    m.model.answers.push((input: PassInput) => ({ output: {
      topics: [{ slug: 'notes' }], consumed: [{ hash: input.tail[0]!.hash, to: 'rule' }], ...NONE,
      rules_new: [{ text: 'Релизы по средам.', source_hash: input.tail[0]!.hash }],
    } }));
    const r = await m.comp.run('project', m.p.id, { trigger: 'now' });
    expect(r.status).toBe('live');
    expect(m.team.memory.rules('project', m.p.id, ['approved']).map((x) => x.text)).toEqual(['Релизы по средам.']);
  });

  it('a review of an old proposal in mode full calls no model and puts the proposal live as it is', async () => {
    const m = memTeam();
    m.note('Первая запись.');
    m.model.answers.push((input) => ({ output: plainAnswer(input) }));
    await m.comp.run('project', m.p.id, { trigger: 'now' });
    const proposed = m.team.memory.proposed('project', m.p.id)!;
    m.tick(REVIEW_FRESH_MS + 60_000);
    m.db.setSetting('memory.mode', 'full');
    m.model.fallback = (input) => ({ output: plainAnswer(input) });
    const out = await m.team.memory.review('project', m.p.id);
    expect(m.model.calls).toHaveLength(1);
    expect(out).toEqual({ versionId: proposed.id, fresh: false });
    expect(m.team.memory.section('project', m.p.id).liveVersionId).toBe(proposed.id);
  });

  it('an entry withdrawn before the owner restored the change made from it does not deadlock the next passes', async () => {
    const m = memTeam();
    m.note('Выкладка по пятницам.');
    await goLive(m);
    m.note('Выкладка по вторникам.');
    m.model.answers.push((input: PassInput) => ({ output: plainAnswer(input, {
      topics: [{ slug: 'notes', text: 'Выкладка по вторникам.' }],
      changes: [{ kind: 'removed', topic: 'notes', before: 'Выкладка по пятницам.', after: '', reason: 'сменилось', source_ref: `entry:${input.tail[0]!.hash}` }],
    }) }));
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
    // the owner first takes the entry out of the journal ...
    const before = m.project().memory;
    const after = before.split('\n').filter((l) => !l.includes('пятницам')).join('\n');
    m.team.memory.journalEdited('project', m.p.id, before, after);
    m.db.update('projects', m.p.id, { memory: after });
    const w = m.team.memory.section('project', m.p.id).withdrawn;
    expect(w).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 5));   // the restore comes strictly later than the withdrawal
    // ... and then restores the change made from it
    m.team.memory.restoreChange(m.team.memory.changes('project', m.p.id)[0]!.id);
    // whatever the model does about the withdrawn entry, some reasonable answer must pass
    const tries: ((input: PassInput) => unknown)[] = [
      (input) => plainAnswer(input, { topics: [{ slug: 'notes', text: 'Выкладка по вторникам.' }],
        changes: [{ kind: 'removed', topic: 'notes', before: 'Выкладка по пятницам.', after: '', reason: 'запись снята', source_ref: `withdrawn:${input.withdrawn[0]!.hash}` }] }),
      (input) => plainAnswer(input),
    ];
    const results: string[] = [];
    for (const t of tries) {
      m.model.answers.push((input: PassInput) => ({ output: t(input) }));
      const r = await m.comp.run('project', m.p.id, { trigger: 'now' });
      results.push(`${r.status}: ${r.reason ?? ''}`);
      if (r.status === 'live') break;
    }
    expect(results.some((x) => x.startsWith('live')), results.join('\n')).toBe(true);
  });
  it('restoring an unrelated change on the same topic does not let the next pass keep what came from a withdrawn entry', async () => {
    const m = memTeam();
    m.note('Выкладка по пятницам.');
    m.note('Склад в Твери.');
    await goLive(m);
    m.note('Выкладка по вторникам.');
    m.model.answers.push((input: PassInput) => ({ output: plainAnswer(input, {
      topics: [{ slug: 'notes', text: 'Склад в Твери.\nВыкладка по вторникам.' }],
      changes: [{ kind: 'removed', topic: 'notes', before: 'Выкладка по пятницам.', after: '', reason: 'сменилось', source_ref: `entry:${input.tail[0]!.hash}` }],
    }) }));
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
    // the owner takes the warehouse entry out of the journal ...
    const before = m.project().memory;
    const after = before.split('\n').filter((l) => !l.includes('Твери')).join('\n');
    m.team.memory.journalEdited('project', m.p.id, before, after);
    m.db.update('projects', m.p.id, { memory: after });
    expect(m.team.memory.section('project', m.p.id).withdrawn).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 5));
    // ... and later puts back the Friday line, which has nothing to do with the warehouse
    m.team.memory.restoreChange(m.team.memory.changes('project', m.p.id)[0]!.id);
    // a pass that ignores the withdrawn entry must still be rejected (edit 1: what came from it goes)
    m.model.answers.push((input: PassInput) => ({ output: plainAnswer(input) }));
    const r = await m.comp.run('project', m.p.id, { trigger: 'now' });
    const sys = m.team.memory.sectionSystem('project', m.p.id, m.project().memory);
    expect(`${r.status}: ${r.reason ?? ''}`, sys).toMatch(/^rejected: withdrawn_ignored/);
  });
  it('an entry withdrawn before the owner restored the change made from it does not deadlock the passes when the topic paraphrases it', async () => {
    const m = memTeam();
    m.note('Выкладка по пятницам.');
    // the model writes topics in its own words, as it normally does
    await goLive(m, 'project', m.p.id, (input) => ({ ...plainAnswer(input), topics: [{ slug: 'notes', title: 'Заметки', summary: 'Разное', place: 'body', text: 'Выкладку делаем по пятницам.' }] }));
    m.note('Выкладка по вторникам.');
    m.model.answers.push((input: PassInput) => ({ output: plainAnswer(input, {
      topics: [{ slug: 'notes', text: 'Выкладку делаем по вторникам.' }],
      changes: [{ kind: 'removed', topic: 'notes', before: 'Выкладку делаем по пятницам.', after: '', reason: 'сменилось', source_ref: `entry:${input.tail[0]!.hash}` }],
    }) }));
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
    const before = m.project().memory;
    const after = before.split('\n').filter((l) => !l.includes('пятницам')).join('\n');
    m.team.memory.journalEdited('project', m.p.id, before, after);
    m.db.update('projects', m.p.id, { memory: after });
    expect(m.team.memory.section('project', m.p.id).withdrawn).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 5));
    m.team.memory.restoreChange(m.team.memory.changes('project', m.p.id)[0]!.id);
    expect(m.team.memory.topics('project', m.p.id)[0]!.text).toContain('Выкладку делаем по пятницам.');
    const tries: ((input: PassInput) => unknown)[] = [
      (input) => plainAnswer(input, { topics: [{ slug: 'notes', text: 'Выкладку делаем по вторникам.' }],
        changes: [{ kind: 'removed', topic: 'notes', before: 'Выкладку делаем по пятницам.', after: '', reason: 'запись снята', source_ref: `withdrawn:${input.withdrawn[0]!.hash}` }] }),
      (input) => plainAnswer(input),
    ];
    const results: string[] = [];
    for (const t of tries) {
      m.model.answers.push((input: PassInput) => ({ output: t(input) }));
      const r = await m.comp.run('project', m.p.id, { trigger: 'now' });
      results.push(`${r.status}: ${r.reason ?? ''}`);
      if (r.status === 'live') break;
    }
    expect(results.some((x) => x.startsWith('live')), results.join('\n')).toBe(true);
  });
  it('a withdrawn entry of the same topic does not let the next pass take away an unrelated change the owner restored', async () => {
    const m = memTeam();
    m.note('Выкладка по пятницам.');
    m.note('Склад в Твери.');
    await goLive(m);
    m.note('Выкладка по вторникам.');
    m.model.answers.push((input: PassInput) => ({ output: plainAnswer(input, {
      topics: [{ slug: 'notes', text: 'Склад в Твери.\nВыкладка по вторникам.' }],
      changes: [{ kind: 'removed', topic: 'notes', before: 'Выкладка по пятницам.', after: '', reason: 'сменилось', source_ref: `entry:${input.tail[0]!.hash}` }],
    }) }));
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
    // the owner takes the warehouse entry out of the journal ...
    const before = m.project().memory;
    const after = before.split('\n').filter((l) => !l.includes('Твери')).join('\n');
    m.team.memory.journalEdited('project', m.p.id, before, after);
    m.db.update('projects', m.p.id, { memory: after });
    await new Promise((r) => setTimeout(r, 5));
    // ... and later puts back the Friday line, which has nothing to do with the warehouse
    m.team.memory.restoreChange(m.team.memory.changes('project', m.p.id)[0]!.id);
    expect(m.team.memory.topics('project', m.p.id)[0]!.text).toContain('Выкладка по пятницам.');
    // the pass removes the warehouse (right) and, citing the same withdrawn warehouse entry, the restored Friday line (wrong)
    m.model.answers.push((input: PassInput) => ({ output: plainAnswer(input, {
      topics: [{ slug: 'notes', text: 'Выкладка по вторникам.' }],
      changes: [
        { kind: 'removed', topic: 'notes', before: 'Склад в Твери.', after: '', reason: 'запись снята', source_ref: `withdrawn:${input.withdrawn[0]!.hash}` },
        { kind: 'removed', topic: 'notes', before: 'Выкладка по пятницам.', after: '', reason: 'запись снята', source_ref: `withdrawn:${input.withdrawn[0]!.hash}` },
      ],
    }) }));
    const r = await m.comp.run('project', m.p.id, { trigger: 'now' });
    // the warehouse withdrawal is no newer refutation of the Friday line: the owner's restore must hold
    expect(`${r.status}: ${r.reason ?? ''}`).toMatch(/^rejected: repeat_restored/);
    expect(m.team.memory.topics('project', m.p.id)[0]!.text).toContain('Выкладка по пятницам.');
  });
  it('a withdrawn entry of the same topic that only shares words with a restored line does not let the pass take that line away', async () => {
    const m = memTeam();
    m.note('Склад в Твери закрыт по понедельникам.');
    m.note('Склад в Твери закрыт по субботам.');
    await goLive(m);
    m.note('Склад в Твери теперь работает по понедельникам.');
    m.model.answers.push((input: PassInput) => ({ output: plainAnswer(input, {
      topics: [{ slug: 'notes', text: 'Склад в Твери закрыт по субботам.\nСклад в Твери теперь работает по понедельникам.' }],
      changes: [{ kind: 'removed', topic: 'notes', before: 'Склад в Твери закрыт по понедельникам.', after: '', reason: 'сменилось', source_ref: `entry:${input.tail[0]!.hash}` }],
    }) }));
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
    // the owner takes the Saturday entry out of the journal ...
    const before = m.project().memory;
    const after = before.split('\n').filter((l) => !l.includes('субботам')).join('\n');
    m.team.memory.journalEdited('project', m.p.id, before, after);
    m.db.update('projects', m.p.id, { memory: after });
    await new Promise((r) => setTimeout(r, 5));
    // ... and puts back the Monday line: a different fact that merely shares most words with the Saturday one
    m.team.memory.restoreChange(m.team.memory.changes('project', m.p.id)[0]!.id);
    expect(m.team.memory.topics('project', m.p.id)[0]!.text).toContain('закрыт по понедельникам.');
    m.model.answers.push((input: PassInput) => ({ output: plainAnswer(input, {
      topics: [{ slug: 'notes', text: 'Склад в Твери теперь работает по понедельникам.' }],
      changes: [
        { kind: 'removed', topic: 'notes', before: 'Склад в Твери закрыт по субботам.', after: '', reason: 'запись снята', source_ref: `withdrawn:${input.withdrawn[0]!.hash}` },
        { kind: 'removed', topic: 'notes', before: 'Склад в Твери закрыт по понедельникам.', after: '', reason: 'запись снята', source_ref: `withdrawn:${input.withdrawn[0]!.hash}` },
      ],
    }) }));
    const r = await m.comp.run('project', m.p.id, { trigger: 'now' });
    // taking out the Saturday entry refutes nothing about Mondays: the owner's restore must hold
    expect(`${r.status}: ${r.reason ?? ''}`).toMatch(/^rejected: repeat_restored/);
    expect(m.team.memory.topics('project', m.p.id)[0]!.text).toContain('закрыт по понедельникам.');
  });

  // A topic usually holds several entries, and the pass input does not tell the model which entries went into a topic,
  // so a removal of an older fact records no source (`from_hashes` = []). Withdrawal and restore must still not deadlock.
  for (const order of ['withdraw-then-restore', 'restore-then-withdraw'] as const) {
    it(`a topic with several entries: ${order} of the entry a removed line came from does not deadlock the passes`, async () => {
      const m = memTeam();
      m.note('Выкладка по пятницам.');
      m.note('Склад в Твери.');
      await goLive(m);
      expect(m.team.memory.topics('project', m.p.id)).toHaveLength(1);
      m.note('Выкладка по вторникам.');
      m.model.answers.push((input: PassInput) => ({ output: plainAnswer(input, {
        topics: [{ slug: 'notes', text: 'Склад в Твери.\nВыкладка по вторникам.' }],
        changes: [{ kind: 'removed', topic: 'notes', before: 'Выкладка по пятницам.', after: '', reason: 'сменилось', source_ref: `entry:${input.tail[0]!.hash}` }],
      }) }));
      expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
      const withdraw = () => {
        const before = m.project().memory;
        const after = before.split('\n').filter((l) => !l.includes('пятницам')).join('\n');
        m.team.memory.journalEdited('project', m.p.id, before, after);
        m.db.update('projects', m.p.id, { memory: after });
        expect(m.team.memory.section('project', m.p.id).withdrawn).toHaveLength(1);
      };
      const restore = () => m.team.memory.restoreChange(m.team.memory.changes('project', m.p.id)[0]!.id);
      if (order === 'withdraw-then-restore') { withdraw(); await new Promise((r) => setTimeout(r, 5)); restore(); }
      else { restore(); await new Promise((r) => setTimeout(r, 5)); withdraw(); }
      expect(m.team.memory.topics('project', m.p.id)[0]!.text).toContain('Выкладка по пятницам.');
      // the two honest answers: take the line out because its entry was withdrawn, or keep it because the owner restored it
      const tries: ((input: PassInput) => unknown)[] = [
        (input) => plainAnswer(input, { topics: [{ slug: 'notes', text: 'Склад в Твери.\nВыкладка по вторникам.' }],
          changes: [{ kind: 'removed', topic: 'notes', before: 'Выкладка по пятницам.', after: '', reason: 'запись снята', source_ref: `withdrawn:${input.withdrawn[0]!.hash}` }] }),
        (input) => plainAnswer(input),
      ];
      const results: string[] = [];
      for (const t of tries) {
        m.model.answers.push((input: PassInput) => ({ output: t(input) }));
        const r = await m.comp.run('project', m.p.id, { trigger: 'now' });
        results.push(`${r.status}: ${r.reason ?? ''}`);
        if (r.status === 'live') break;
      }
      expect(results.some((x) => x.startsWith('live')), results.join('\n')).toBe(true);
    });
  }
});

/**
 * The entries of the first topic the pass shows (`entries`) whose text has one of `parts`, or all of them: the `from` a
 * model names for a removal on a topic of several entries, which the code requires.
 */
const fromOf = (input: PassInput, ...parts: string[]) => input.topics[0]!.entries!.filter((e) => !parts.length || parts.some((p) => e.text.includes(p))).map((e) => e.hash);

describe('memory compression: edge cases (retold topics)', () => {
  // The pass prompt asks the model to write a topic as coherent text, not to copy entries, so the topic line is usually a
  // retelling of its entry. With several entries in the topic and no provenance recorded, the restore must still not deadlock.
  for (const order of ['withdraw-then-restore', 'restore-then-withdraw'] as const) {
    it(`a retold topic with several entries: ${order} of the entry a removed line came from does not deadlock the passes`, async () => {
      const m = memTeam();
      m.note('Релизы выкладываем по пятницам после обеда.');
      m.note('Склад находится в Твери.');
      await goLive(m, 'project', m.p.id, (input) => ({ ...plainAnswer(input),
        topics: [{ slug: 'notes', title: 'Заметки', summary: 'Разное из журнала', place: 'body', text: 'Склад: Тверь.\nВыкладка по пятницам.' }] }));
      expect(m.team.memory.topics('project', m.p.id)[0]!.text).toBe('Склад: Тверь.\nВыкладка по пятницам.');
      m.note('Выкладка по вторникам.');
      m.model.answers.push((input: PassInput) => ({ output: plainAnswer(input, {
        topics: [{ slug: 'notes', text: 'Склад: Тверь.\nВыкладка по вторникам.' }],
        changes: [{ kind: 'removed', topic: 'notes', before: 'Выкладка по пятницам.', after: 'Выкладка по вторникам.', reason: 'сменилось', source_ref: `entry:${input.tail[0]!.hash}`, from: fromOf(input, 'пятницам') }],
      }) }));
      expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
      const withdraw = () => {
        const before = m.project().memory;
        const after = before.split('\n').filter((l) => !l.includes('пятницам')).join('\n');
        m.team.memory.journalEdited('project', m.p.id, before, after);
        m.db.update('projects', m.p.id, { memory: after });
        expect(m.team.memory.section('project', m.p.id).withdrawn).toHaveLength(1);
      };
      const restore = () => m.team.memory.restoreChange(m.team.memory.changes('project', m.p.id)[0]!.id);
      if (order === 'withdraw-then-restore') { withdraw(); await new Promise((r) => setTimeout(r, 5)); restore(); }
      else { restore(); await new Promise((r) => setTimeout(r, 5)); withdraw(); }
      const now = m.team.memory.topics('project', m.p.id)[0]!.text;
      expect(now).toContain('Выкладка по пятницам.');
      const tries: ((input: PassInput) => unknown)[] = [
        (input) => plainAnswer(input, { topics: [{ slug: 'notes', text: now.replace(/\n?Выкладка по пятницам\./, '') }],
          changes: [{ kind: 'removed', topic: 'notes', before: 'Выкладка по пятницам.', after: '', reason: 'запись снята', source_ref: `withdrawn:${input.withdrawn[0]!.hash}` }] }),
        (input) => plainAnswer(input),
      ];
      const results: string[] = [];
      for (const t of tries) {
        m.model.answers.push((input: PassInput) => ({ output: t(input) }));
        const r = await m.comp.run('project', m.p.id, { trigger: 'now' });
        results.push(`${r.status}: ${r.reason ?? ''}`);
        if (r.status === 'live') break;
      }
      expect(results.some((x) => x.startsWith('live')), results.join('\n')).toBe(true);
    });
  }
});

describe('memory compression: edge cases (a line built from two entries)', () => {
  // A coherent topic line often joins two facts of one topic. The removal guess then picks the entry with more shared
  // words, which may not be the one the owner later withdraws; the restore must still not deadlock the passes.
  for (const order of ['withdraw-then-restore', 'restore-then-withdraw'] as const) {
    it(`a line joining two entries: ${order} of one of them does not deadlock the passes`, async () => {
      const m = memTeam();
      m.note('Релизы выкладываем по пятницам после обеда.');
      m.note('Релизы выкладываем через GitHub Actions.');
      const line = 'Релизы по пятницам через GitHub Actions.';
      await goLive(m, 'project', m.p.id, (input) => ({ ...plainAnswer(input),
        topics: [{ slug: 'notes', title: 'Релизы', summary: 'Как выкладываем', place: 'body', text: line }] }));
      expect(m.team.memory.topics('project', m.p.id)[0]!.text).toBe(line);
      m.note('Релизы теперь по вторникам.');
      m.model.answers.push((input: PassInput) => ({ output: plainAnswer(input, {
        topics: [{ slug: 'notes', text: 'Релизы по вторникам через GitHub Actions.' }],
        changes: [{ kind: 'removed', topic: 'notes', before: line, after: 'Релизы по вторникам через GitHub Actions.', reason: 'сменился день', source_ref: `entry:${input.tail[0]!.hash}`, from: fromOf(input) }],
      }) }));
      expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
      const withdraw = () => {
        const before = m.project().memory;
        const after = before.split('\n').filter((l) => !l.includes('пятницам')).join('\n');
        m.team.memory.journalEdited('project', m.p.id, before, after);
        m.db.update('projects', m.p.id, { memory: after });
        expect(m.team.memory.section('project', m.p.id).withdrawn).toHaveLength(1);
      };
      const restore = () => m.team.memory.restoreChange(m.team.memory.changes('project', m.p.id)[0]!.id);
      if (order === 'withdraw-then-restore') { withdraw(); await new Promise((r) => setTimeout(r, 5)); restore(); }
      else { restore(); await new Promise((r) => setTimeout(r, 5)); withdraw(); }
      const now = m.team.memory.topics('project', m.p.id)[0]!.text;
      expect(now).toContain(line);
      const tries: ((input: PassInput) => unknown)[] = [
        // drop what the withdrawn entry gave, keep the rest of the line
        (input) => plainAnswer(input, { topics: [{ slug: 'notes', text: now.replace(line, 'Релизы через GitHub Actions.') }],
          changes: [{ kind: 'removed', topic: 'notes', before: line, after: 'Релизы через GitHub Actions.', reason: 'запись снята', source_ref: `withdrawn:${input.withdrawn[0]!.hash}` }] }),
        // keep the restored line as it is
        (input) => plainAnswer(input),
      ];
      const results: string[] = [];
      for (const t of tries) {
        m.model.answers.push((input: PassInput) => ({ output: t(input) }));
        const r = await m.comp.run('project', m.p.id, { trigger: 'now' });
        results.push(`${r.status}: ${r.reason ?? ''}`);
        if (r.status === 'live') break;
      }
      expect(results.some((x) => x.startsWith('live')), results.join('\n')).toBe(true);
    });
  }
});

describe('memory compression: edge cases (a retold line built from two entries)', () => {
  // The line joins two facts, but retells one of them in other words ("после обеда" → "во второй половине дня",
  // "по пятницам" → "по пт"). Nothing of that entry's own words is left in the line, so the removal guess names only
  // the other entry; withdrawing the retold one and restoring the change must still not deadlock the passes.
  for (const order of ['withdraw-then-restore', 'restore-then-withdraw'] as const) {
    it(`a retold line joining two entries: ${order} of the retold one does not deadlock the passes`, async () => {
      const m = memTeam();
      m.note('Релизы выкладываем по пятницам после обеда.');
      m.note('Релизы выкладываем через GitHub Actions.');
      const line = 'Релизы по пт во второй половине дня, через GitHub Actions.';
      await goLive(m, 'project', m.p.id, (input) => ({ ...plainAnswer(input),
        topics: [{ slug: 'notes', title: 'Релизы', summary: 'Как выкладываем', place: 'body', text: line }] }));
      m.note('Релизы теперь по вторникам.');
      const next = 'Релизы по вторникам через GitHub Actions.';
      m.model.answers.push((input: PassInput) => ({ output: plainAnswer(input, {
        topics: [{ slug: 'notes', text: next }],
        changes: [{ kind: 'removed', topic: 'notes', before: line, after: next, reason: 'сменился день', source_ref: `entry:${input.tail[0]!.hash}`, from: fromOf(input) }],
      }) }));
      expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
      const withdraw = () => {
        const before = m.project().memory;
        const after = before.split('\n').filter((l) => !l.includes('пятницам')).join('\n');
        m.team.memory.journalEdited('project', m.p.id, before, after);
        m.db.update('projects', m.p.id, { memory: after });
        expect(m.team.memory.section('project', m.p.id).withdrawn).toHaveLength(1);
      };
      const restore = () => m.team.memory.restoreChange(m.team.memory.changes('project', m.p.id)[0]!.id);
      if (order === 'withdraw-then-restore') { withdraw(); await new Promise((r) => setTimeout(r, 5)); restore(); }
      else { restore(); await new Promise((r) => setTimeout(r, 5)); withdraw(); }
      const now = m.team.memory.topics('project', m.p.id)[0]!.text;
      expect(now).toContain(line);
      const tries: ((input: PassInput) => unknown)[] = [
        (input) => plainAnswer(input, { topics: [{ slug: 'notes', text: now.replace(line, 'Релизы через GitHub Actions.') }],
          changes: [{ kind: 'removed', topic: 'notes', before: line, after: 'Релизы через GitHub Actions.', reason: 'запись снята', source_ref: `withdrawn:${input.withdrawn[0]!.hash}` }] }),
        (input) => plainAnswer(input),
      ];
      const results: string[] = [];
      for (const t of tries) {
        m.model.answers.push((input: PassInput) => ({ output: t(input) }));
        const r = await m.comp.run('project', m.p.id, { trigger: 'now' });
        results.push(`${r.status}: ${r.reason ?? ''}`);
        if (r.status === 'live') break;
      }
      expect(results.some((x) => x.startsWith('live')), results.join('\n')).toBe(true);
    });
  }
});

describe('memory compression: edge cases (unknown provenance of a retold line)', () => {
  // The topic retells its entries ("Выкладку делаем по пятницам."), as the model normally writes, and the removal pass
  // names no `from` (it is optional). The removed line then has no recorded source. A withdrawal of another, unrelated
  // entry of the same topic must still neither take away the line the owner restored nor be ignored by the next pass.
  const setup = async () => {
    const m = memTeam();
    m.note('Выкладка по пятницам.');
    m.note('Склад в Твери.');
    await goLive(m, 'project', m.p.id, (input) => ({ ...plainAnswer(input),
      topics: [{ slug: 'notes', title: 'Заметки', summary: 'Разное', place: 'body', text: 'Склад в Твери.\nВыкладку делаем по пятницам.' }] }));
    m.note('Выкладка по вторникам.');
    m.model.answers.push((input: PassInput) => ({ output: plainAnswer(input, {
      topics: [{ slug: 'notes', text: 'Склад в Твери.\nВыкладку делаем по вторникам.' }],
      changes: [{ kind: 'removed', topic: 'notes', before: 'Выкладку делаем по пятницам.', after: '', reason: 'сменилось', source_ref: `entry:${input.tail[0]!.hash}`, from: fromOf(input, 'пятницам') }],
    }) }));
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
    const withdrawWarehouse = () => {
      const before = m.project().memory;
      const after = before.split('\n').filter((l) => !l.includes('Твери')).join('\n');
      m.team.memory.journalEdited('project', m.p.id, before, after);
      m.db.update('projects', m.p.id, { memory: after });
      expect(m.team.memory.section('project', m.p.id).withdrawn).toHaveLength(1);
    };
    const restoreFriday = () => m.team.memory.restoreChange(m.team.memory.changes('project', m.p.id)[0]!.id);
    return { m, withdrawWarehouse, restoreFriday };
  };

  it('withdrawing the warehouse entry after the restore does not let the pass take away the restored Friday line', async () => {
    const { m, withdrawWarehouse, restoreFriday } = await setup();
    restoreFriday();
    await new Promise((r) => setTimeout(r, 5));
    withdrawWarehouse();
    m.model.answers.push((input: PassInput) => ({ output: plainAnswer(input, {
      topics: [{ slug: 'notes', text: 'Выкладку делаем по вторникам.' }],
      changes: [
        { kind: 'removed', topic: 'notes', before: 'Склад в Твери.', after: '', reason: 'запись снята', source_ref: `withdrawn:${input.withdrawn[0]!.hash}` },
        // the model names the withdrawn warehouse entry as the Friday line's source (a bare citation is not accepted)
        { kind: 'removed', topic: 'notes', before: 'Выкладку делаем по пятницам.', after: '', reason: 'запись снята', source_ref: `withdrawn:${input.withdrawn[0]!.hash}`, from: [input.withdrawn[0]!.hash] },
      ],
    }) }));
    const r = await m.comp.run('project', m.p.id, { trigger: 'now' });
    expect(`${r.status}: ${r.reason ?? ''}`).toMatch(/^rejected: repeat_restored/);
    expect(m.team.memory.topics('project', m.p.id)[0]!.text).toContain('Выкладку делаем по пятницам.');
  });

  it('restoring the Friday line after withdrawing the warehouse entry does not let the pass keep the warehouse', async () => {
    const { m, withdrawWarehouse, restoreFriday } = await setup();
    withdrawWarehouse();
    await new Promise((r) => setTimeout(r, 5));
    restoreFriday();
    m.model.answers.push((input: PassInput) => ({ output: plainAnswer(input) }));
    const r = await m.comp.run('project', m.p.id, { trigger: 'now' });
    expect(`${r.status}: ${r.reason ?? ''}`, m.team.memory.topics('project', m.p.id)[0]!.text).toMatch(/^rejected: withdrawn_ignored/);
  });
});

describe('memory compression: edge cases (provenance taken from a withdrawn citation)', () => {
  // A change on a topic of several entries that cites `withdrawn:<hash>` and names no `from` records no provenance (the
  // citation says what refutes the text, not where it came from). When the model takes out, with that citation, a line that came from ANOTHER entry, the owner
  // restores the line; when he later withdraws the entry the line really came from, some answer must still pass.
  it('a line wrongly removed under another withdrawn entry, restored, then its own entry withdrawn: the next pass is not stuck', async () => {
    const m = memTeam();
    m.note('Выкладка по пятницам.');
    m.note('Склад в Твери.');
    await goLive(m, 'project', m.p.id, (input) => ({ ...plainAnswer(input),
      topics: [{ slug: 'notes', title: 'Заметки', summary: 'Разное', place: 'body', text: 'Склад в Твери.\nВыкладку делаем по пятницам.' }] }));
    const withdraw = (part: string) => {
      const before = m.project().memory;
      const after = before.split('\n').filter((l) => !l.includes(part)).join('\n');
      m.team.memory.journalEdited('project', m.p.id, before, after);
      m.db.update('projects', m.p.id, { memory: after });
    };
    // the owner withdraws the warehouse entry; the pass takes out the warehouse AND (wrongly) the Friday line, both
    // citing the withdrawn warehouse entry, without `from`
    withdraw('Твери');
    // a bare citation is not provenance: the Friday line (a retelling, in a topic of two entries) needs `from`
    const both = (from?: (input: PassInput) => string[]) => (input: PassInput) => ({ output: plainAnswer(input, {
      topics: [{ slug: 'notes', text: '—' }],
      changes: [
        { kind: 'removed', topic: 'notes', before: 'Склад в Твери.', after: '', reason: 'запись снята', source_ref: `withdrawn:${input.withdrawn[0]!.hash}` },
        { kind: 'removed', topic: 'notes', before: 'Выкладку делаем по пятницам.', after: '', reason: 'запись снята', source_ref: `withdrawn:${input.withdrawn[0]!.hash}`, ...(from ? { from: from(input) } : {}) },
      ],
    }) });
    m.model.answers.push(both());
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).reason).toMatch(/^change_from/);
    // the model names where the line came from (the Friday entry), so its provenance is recorded
    m.model.answers.push(both((input) => input.topics[0]!.entries!.filter((e) => e.text.includes('пятницам')).map((e) => e.hash)));
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
    // the owner puts the Friday line back ...
    const friday = m.team.memory.changes('project', m.p.id).find((c) => c.before.includes('пятницам'))!;
    m.team.memory.restoreChange(friday.id);
    expect(m.team.memory.topics('project', m.p.id)[0]!.text).toContain('Выкладку делаем по пятницам.');
    await new Promise((r) => setTimeout(r, 5));
    // ... and later withdraws the Friday entry itself
    withdraw('пятницам');
    expect(m.team.memory.section('project', m.p.id).withdrawn).toHaveLength(1);
    // leaving the Friday line in place is rejected as withdrawn_ignored (the withdrawal is the owner's later word) ...
    m.model.answers.push((input: PassInput) => ({ output: plainAnswer(input) }));
    const keep = await m.comp.run('project', m.p.id, { trigger: 'now' });
    expect(`${keep.status}: ${keep.reason ?? ''}`).toMatch(/^rejected: withdrawn_ignored/);
    // ... and the pass that does what withdrawn_ignored asks for, naming the right source, passes: not stuck.
    // (Run after the keep attempt: an accepted pass clears the withdrawn list, so nothing would be left to ignore.)
    m.model.answers.push((input: PassInput) => ({ output: plainAnswer(input, {
      topics: [{ slug: 'notes', text: '—' }],
      changes: [{ kind: 'removed', topic: 'notes', before: 'Выкладку делаем по пятницам.', after: '', reason: 'запись снята владельцем',
        source_ref: `withdrawn:${input.withdrawn[0]!.hash}`, from: [input.withdrawn[0]!.hash] }],
    }) }));
    const r = await m.comp.run('project', m.p.id, { trigger: 'now' });
    expect(`${r.status}: ${r.reason ?? ''}`).toBe('live: ');
  });
});

describe('memory compression: edge cases (restore after the withdrawal, provenance unknown)', () => {
  // The owner withdraws the entry first and restores the line AFTER that: his later word keeps the text. A change whose
  // provenance was never recorded (a bare withdrawn citation) must not let the next pass take the line away again just
  // because the model now names the withdrawn entry in `from`: the withdrawal is older than the restore.
  it('a line restored after its entry was withdrawn is not removed again by a pass naming that entry in from', async () => {
    const m = memTeam();
    m.note('Выкладка по пятницам.');
    m.note('Склад в Твери.');
    await goLive(m, 'project', m.p.id, (input) => ({ ...plainAnswer(input),
      topics: [{ slug: 'notes', title: 'Заметки', summary: 'Разное', place: 'body', text: 'Склад в Твери.\nВыкладку делаем по пятницам.' }] }));
    const withdraw = (part: string) => {
      const before = m.project().memory;
      const after = before.split('\n').filter((l) => !l.includes(part)).join('\n');
      m.team.memory.journalEdited('project', m.p.id, before, after);
      m.db.update('projects', m.p.id, { memory: after });
    };
    withdraw('Твери');
    // a bare citation is not provenance: the Friday line (a retelling, in a topic of two entries) needs `from`
    const both = (from?: (input: PassInput) => string[]) => (input: PassInput) => ({ output: plainAnswer(input, {
      topics: [{ slug: 'notes', text: '—' }],
      changes: [
        { kind: 'removed', topic: 'notes', before: 'Склад в Твери.', after: '', reason: 'запись снята', source_ref: `withdrawn:${input.withdrawn[0]!.hash}` },
        { kind: 'removed', topic: 'notes', before: 'Выкладку делаем по пятницам.', after: '', reason: 'запись снята', source_ref: `withdrawn:${input.withdrawn[0]!.hash}`, ...(from ? { from: from(input) } : {}) },
      ],
    }) });
    m.model.answers.push(both());
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).reason).toMatch(/^change_from/);
    // the model names where the line came from (the Friday entry), so its provenance is recorded
    m.model.answers.push(both((input) => input.topics[0]!.entries!.filter((e) => e.text.includes('пятницам')).map((e) => e.hash)));
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
    const friday = m.team.memory.changes('project', m.p.id).find((c) => c.before.includes('пятницам'))!;
    expect(friday.fromHashes).toHaveLength(1);   // recorded: the Friday entry
    // the owner first withdraws the Friday entry ...
    withdraw('пятницам');
    expect(m.team.memory.section('project', m.p.id).withdrawn).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 5));
    // ... and AFTER that puts the Friday line back: he wants the line kept although the entry is gone
    m.team.memory.restoreChange(friday.id);
    expect(m.team.memory.topics('project', m.p.id)[0]!.text).toContain('Выкладку делаем по пятницам.');
    // the pass takes the restored line away again, naming the withdrawn entry (older than the restore) in from
    m.model.answers.push((input: PassInput) => ({ output: plainAnswer(input, {
      topics: [{ slug: 'notes', text: '—' }],
      changes: [{ kind: 'removed', topic: 'notes', before: 'Выкладку делаем по пятницам.', after: '', reason: 'запись снята владельцем',
        source_ref: `withdrawn:${input.withdrawn[0]!.hash}`, from: [input.withdrawn[0]!.hash] }],
    }) }));
    const r = await m.comp.run('project', m.p.id, { trigger: 'now' });
    // the restore is the owner's later word: undoing it without a newer refutation must be rejected
    expect(`${r.status}: ${r.reason ?? ''}`, m.team.memory.topics('project', m.p.id)[0]!.text).toMatch(/^rejected: repeat_restored/);
    expect(m.team.memory.topics('project', m.p.id)[0]!.text).toContain('Выкладку делаем по пятницам.');
  });
});

describe('memory compression: edge cases (bare withdrawn citation, provenance taken from the restored change)', () => {
  // A change citing `withdrawn:X` without `from` on a topic of several entries is accepted when the owner restored that
  // text earlier and the provenance recorded with the restore names X. The time order still decides: a withdrawal after
  // the restore removes the line, a withdrawal before it keeps the line.
  const setup = async () => {
    const m = memTeam();
    m.note('Выкладка по пятницам.');
    m.note('Склад в Твери.');
    await goLive(m, 'project', m.p.id, (input) => ({ ...plainAnswer(input),
      topics: [{ slug: 'notes', title: 'Заметки', summary: 'Разное', place: 'body', text: 'Склад в Твери.\nВыкладку делаем по пятницам.' }] }));
    const withdraw = (part: string) => {
      const before = m.project().memory;
      const after = before.split('\n').filter((l) => !l.includes(part)).join('\n');
      m.team.memory.journalEdited('project', m.p.id, before, after);
      m.db.update('projects', m.p.id, { memory: after });
    };
    // the Friday line is resolved by the model (recorded provenance: the Friday entry), then restored by the owner
    m.model.answers.push((input: PassInput) => ({ output: plainAnswer(input, {
      topics: [{ slug: 'notes', text: 'Склад в Твери.' }],
      changes: [{ kind: 'removed', topic: 'notes', before: 'Выкладку делаем по пятницам.', after: '', reason: 'устарело', source_ref: 'topic:notes',
        from: fromOf(input, 'пятницам') }],
    }) }));
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
    const friday = m.team.memory.changes('project', m.p.id).find((c) => c.before.includes('пятницам'))!;
    expect(friday.fromHashes).toHaveLength(1);
    return { m, withdraw, friday };
  };
  const bareRemoval = (input: PassInput) => ({ output: plainAnswer(input, {
    topics: [{ slug: 'notes', text: 'Склад в Твери.' }],
    changes: [{ kind: 'removed', topic: 'notes', before: 'Выкладку делаем по пятницам.', after: '', reason: 'запись снята владельцем',
      source_ref: `withdrawn:${input.withdrawn[0]!.hash}` }],
  }) });

  it('restore, then withdraw: a bare citation of the withdrawn entry removes the line', async () => {
    const { m, withdraw, friday } = await setup();
    m.team.memory.restoreChange(friday.id);
    await new Promise((r) => setTimeout(r, 5));
    withdraw('пятницам');
    m.model.answers.push(bareRemoval);
    const r = await m.comp.run('project', m.p.id, { trigger: 'now' });
    expect(`${r.status}: ${r.reason ?? ''}`).toBe('live: ');
    expect(m.team.memory.topics('project', m.p.id)[0]!.text).not.toContain('пятницам');
    const again = m.team.memory.changes('project', m.p.id).filter((c) => c.before.includes('пятницам'));
    expect(again.some((c) => c.id !== friday.id && c.fromHashes.length === 1)).toBe(true);
  });

  it('withdraw, then restore: a bare citation is rejected and keeping the line passes', async () => {
    const { m, withdraw, friday } = await setup();
    withdraw('пятницам');
    await new Promise((r) => setTimeout(r, 5));
    m.team.memory.restoreChange(friday.id);
    m.model.answers.push(bareRemoval);
    const r = await m.comp.run('project', m.p.id, { trigger: 'now' });
    expect(`${r.status}: ${r.reason ?? ''}`).toMatch(/^rejected: repeat_restored/);
    m.model.answers.push((input: PassInput) => ({ output: plainAnswer(input) }));
    const keep = await m.comp.run('project', m.p.id, { trigger: 'now' });
    expect(`${keep.status}: ${keep.reason ?? ''}`).toBe('live: ');
    expect(m.team.memory.topics('project', m.p.id)[0]!.text).toContain('Выкладку делаем по пятницам.');
  });
});

describe('memory compression: entries withdrawn while a pass runs, in a topic of several entries', () => {
  const withdrawOf = (m: ReturnType<typeof memTeam>) => (part: string) => {
    const b = m.project().memory; const a = b.split('\n').filter((l) => !l.includes(part)).join('\n');
    m.team.memory.journalEdited('project', m.p.id, b, a); m.db.update('projects', m.p.id, { memory: a });
  };

  it('a tail entry deleted mid-pass can be taken out by the next pass, naming it as the source', async () => {
    const m = memTeam(); const withdraw = withdrawOf(m);
    m.note('Склад в Твери.'); m.note('Курьер Пётр.'); m.note('Упаковка крафт.');
    await goLive(m);
    m.note('Скидка по средам.');
    // the pass puts the new entry into the topic; the owner deletes that entry while the model works
    m.model.answers.push((input: PassInput) => { const out = plainAnswer(input); withdraw('Скидка по средам'); return { output: out }; });
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
    const w = m.team.memory.section('project', m.p.id).withdrawn;
    expect(w).toHaveLength(1);
    expect(m.team.memory.topics('project', m.p.id).find((t) => t.slug === 'notes')!.text).toContain('Скидка по средам.');
    // the next pass removes what came from it, honestly naming the withdrawn entry as the source
    m.model.answers.push((input: PassInput) => {
      const hw = input.withdrawn[0]!.hash; const line = input.withdrawn[0]!.text;
      const t = input.topics.find((x) => x.slug === 'notes')!;
      return { output: { ...NONE, topics: [{ slug: 'notes', text: t.text.split('\n').filter((l) => l !== line).join('\n') }], consumed: [],
        changes: [{ kind: 'removed', topic: 'notes', before: line, after: '', reason: 'запись снята владельцем', source_ref: `withdrawn:${hw}`, from: [hw] }] } };
    });
    const r = await m.comp.run('project', m.p.id, { trigger: 'now' });
    expect(r.reason ?? '').toBe('');
    expect(r.status).toBe('live');
  });

  it('the same answer without from is accepted too: the removed text is word for word the withdrawn entry', async () => {
    const m = memTeam(); const withdraw = withdrawOf(m);
    m.note('Склад в Твери.'); m.note('Курьер Пётр.'); m.note('Упаковка крафт.');
    await goLive(m);
    m.note('Скидка по средам.');
    m.model.answers.push((input: PassInput) => { const out = plainAnswer(input); withdraw('Скидка по средам'); return { output: out }; });
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
    m.model.answers.push((input: PassInput) => {
      const hw = input.withdrawn[0]!.hash; const line = input.withdrawn[0]!.text;
      const t = input.topics.find((x) => x.slug === 'notes')!;
      return { output: { ...NONE, topics: [{ slug: 'notes', text: t.text.split('\n').filter((l) => l !== line).join('\n') }], consumed: [],
        changes: [{ kind: 'removed', topic: 'notes', before: line, after: '', reason: 'запись снята владельцем', source_ref: `withdrawn:${hw}` }] } };
    });
    const r = await m.comp.run('project', m.p.id, { trigger: 'now' });
    expect(r.reason ?? '').toBe('');
    expect(r.status).toBe('live');
  });

  it('an old entry withdrawn mid-pass can be taken out by the next pass, naming it as the source', async () => {
    const m = memTeam(); const withdraw = withdrawOf(m);
    m.note('Склад в Твери.'); m.note('Курьер Пётр.'); m.note('Упаковка крафт.');
    await goLive(m);
    m.note('Скидка по средам.');
    m.model.answers.push((input: PassInput) => { const out = plainAnswer(input); withdraw('Курьер Пётр'); return { output: out }; });
    expect((await m.comp.run('project', m.p.id, { trigger: 'now' })).status).toBe('live');
    expect(m.team.memory.section('project', m.p.id).withdrawn).toHaveLength(1);
    m.model.answers.push((input: PassInput) => {
      const hw = input.withdrawn[0]!.hash; const line = input.withdrawn[0]!.text;
      const t = input.topics.find((x) => x.slug === 'notes')!;
      return { output: { ...NONE, topics: [{ slug: 'notes', text: t.text.split('\n').filter((l) => l !== line).join('\n') }], consumed: [],
        changes: [{ kind: 'removed', topic: 'notes', before: line, after: '', reason: 'запись снята владельцем', source_ref: `withdrawn:${hw}`, from: [hw] }] } };
    });
    const r = await m.comp.run('project', m.p.id, { trigger: 'now' });
    expect(r.reason ?? '').toBe('');
    expect(r.status).toBe('live');
  });
});
