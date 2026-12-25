import { describe, expect, it } from 'vitest';
import { compressAnswer, restoredFrom, sourcesOf, validate, type PassInput, type ValidateCtx } from '../src/memory/schema.js';
import type { MemoryTopic } from '../src/types.js';
import { plainAnswer } from './fakes.js';
import { memTeam, goLive } from './memory-fixture.js';

// everything here is invented
const topicRow = (t: Partial<MemoryTopic> & { slug: string }): MemoryTopic => ({ title: t.slug, summary: '', text: '', place: 'index', pin: null, redirectTo: null, disputed: null, updatedAt: new Date(0).toISOString(), ...t });
const H = (n: number) => n.toString(16).padStart(64, '0');
const E1 = '- 2026-03-02 [выкладка]: Выкладка теперь по вторникам.';
const E2 = '- 2026-03-03: Владелец: в ветку release сливает только он.';

function ctxOf(o: Partial<PassInput> & { pins?: Record<string, 'body' | 'index'>; journal?: string[] } = {}): ValidateCtx {
  const current = [
    topicRow({ slug: 'deploy', title: 'Выкладка', summary: 'Когда выкладываем', text: 'Выкладка по пятницам. Делает Вера.', place: 'body', pin: o.pins?.deploy ?? null }),
    topicRow({ slug: 'ids', title: 'Идентификаторы', summary: 'Формат идентификаторов', text: 'UUID v7.', place: 'index', pin: o.pins?.ids ?? null }),
    topicRow({ slug: 'old', redirectTo: 'ids' }),
  ];
  const tail = o.tail ?? [{ hash: H(1), date: '2026-03-02', text: E1 }, { hash: H(2), date: '2026-03-03', text: E2 }];
  const input: PassInput = {
    section: { scope: 'project', name: 'выдуманный' }, today: '2026-03-10', first_pass: false, full_check: false, changed_topics: [],
    topics: current.filter((t) => !t.redirectTo).map((t) => ({ slug: t.slug, title: t.title, summary: t.summary, place: t.place, pin: t.pin, text: t.text, disputed: t.disputed })),
    redirects: [{ from: 'old', to: 'ids' }], tail, withdrawn: o.withdrawn ?? [], rules_approved: o.rules_approved ?? [{ id: 'mr_a', text: 'Старое правило.' }], rules_removed: [],
    dispute_answers: o.dispute_answers ?? [], restored_changes: o.restored_changes ?? [], limits: { body_max: 1000, index_max: 10 },
  };
  return { input, current, journalHashes: new Set([...(o.journal ?? []), ...tail.map((t) => t.hash), H(3)]), ruleTexts: new Set(['старое правило.']), now: '2026-03-10T04:00:00.000Z' };
}
function good(): any {
  return {
    topics: [{ slug: 'deploy', text: 'Выкладка по вторникам. Делает Вера.' }, { slug: 'ids' }],
    consumed: [{ hash: H(1), to: 'deploy' }, { hash: H(2), to: 'rule' }],
    rules_new: [{ text: 'В ветку release сливает только владелец.', source_hash: H(2) }],
    changes: [{ kind: 'removed', topic: 'deploy', before: 'по пятницам', after: 'по вторникам', reason: 'день сменился', source_ref: `entry:${H(1)}` }],
    merges: [], disputes: [], answers_applied: [], rule_conflicts: [],
  };
}
const code = (answer: unknown, ctx = ctxOf()) => { const v = validate(answer, ctx); return v.ok ? 'ok' : v.code; };
const mut = (f: (a: any) => void) => { const a = good(); f(a); return a; };

describe('memory pass answer: checks in code', () => {
  it('accepts a valid answer: patched topics, redirects kept, every tail entry accounted, the new rule', () => {
    const v = validate(good(), ctxOf());
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.result.topics.map((t) => [t.slug, t.redirectTo, t.place])).toEqual([['deploy', null, 'body'], ['ids', null, 'index'], ['old', 'ids', 'index']]);
    expect(v.result.topics.find((t) => t.slug === 'deploy')!.text).toBe('Выкладка по вторникам. Делает Вера.');
    expect(v.result.topics.find((t) => t.slug === 'ids')!.updatedAt).toBe(new Date(0).toISOString());   // untouched
    expect(v.result.consumed).toEqual({ [H(1)]: 'deploy', [H(2)]: 'rule' });
    expect(v.result.rulesNew).toEqual([{ text: 'В ветку release сливает только владелец.', sourceHash: H(2) }]);
    expect(v.result.bodyChars).toBe('Выкладка по вторникам. Делает Вера.'.length);
  });

  it('schema: no answer, a wrong shape, an unknown field, a bad slug', () => {
    expect(code(null)).toBe('schema');
    expect(code({ topics: 'x' })).toBe('schema');
    expect(code(mut((a) => { a.extra = 1; }))).toBe('schema');
    expect(code(mut((a) => { a.topics.push({ slug: 'Плохой slug', title: 't', summary: 's', place: 'body', text: 'x' }); }))).toBe('schema');
    expect(code(mut((a) => { a.changes[0].source_ref = 'entry:xyz'; }))).toBe('schema');
    expect(code(mut((a) => { a.topics[0].title = 'две\nстроки'; }))).toBe('schema');
  });

  it('tail_unaccounted, unknown_hash, duplicate_hash: consumed is exactly the input tail', () => {
    expect(code(mut((a) => { a.consumed = [a.consumed[0]]; a.rules_new = []; }))).toBe('tail_unaccounted');
    expect(code(mut((a) => { a.consumed.push({ hash: H(9), to: 'deploy' }); }))).toBe('unknown_hash');
    expect(code(mut((a) => { a.consumed.push({ hash: H(1), to: 'ids' }); }))).toBe('duplicate_hash');
  });

  it('consumed_target: a topic of the result, superseded, or rule only with a rule from that entry', () => {
    expect(code(mut((a) => { a.consumed[0].to = 'nope'; }))).toBe('consumed_target');
    expect(code(mut((a) => { a.rules_new = []; }))).toBe('consumed_target');
    expect(code(mut((a) => { a.consumed[0].to = 'old'; }))).toBe('consumed_target');   // a redirect is not a topic
    expect(code(mut((a) => { a.consumed[0].to = 'superseded'; }))).toBe('ok');
  });

  it('topic_new_incomplete, duplicate_slug, redirect_slug', () => {
    expect(code(mut((a) => { a.topics.push({ slug: 'fresh', title: 'Новое' }); }))).toBe('topic_new_incomplete');
    expect(code(mut((a) => { a.topics.push({ slug: 'deploy' }); }))).toBe('duplicate_slug');
    expect(code(mut((a) => { a.topics.push({ slug: 'old', title: 'Старое', summary: 's', place: 'index', text: 'x' }); }))).toBe('redirect_slug');
  });

  it('topic_lost: a topic both kept and merged', () => {
    expect(code(mut((a) => { a.merges = [{ from: ['ids'], to: 'deploy', reason: 'дубль' }]; }))).toBe('topic_lost');
  });

  it('a topic left out of the answer, merged nowhere and not removed, is kept as it was', () => {
    // a pass that looked only at the changed topics names only those
    const v = validate(mut((a) => { a.topics = [a.topics[0]]; }), ctxOf());
    expect(v.ok).toBe(true); if (!v.ok) return;
    const ids = v.result.topics.find((t) => t.slug === 'ids');
    expect(ids?.text).toBe('UUID v7.');
    expect(v.result.deleted).toEqual([]);
  });

  it('pin: a pinned topic keeps its place, and is not merged, merged into, or dropped', () => {
    const pinned = ctxOf({ pins: { deploy: 'body', ids: 'index' } });
    expect(code(mut((a) => { a.topics[0].place = 'index'; }), pinned)).toBe('pin');
    expect(code(mut((a) => { a.topics = [a.topics[0]]; a.merges = [{ from: ['ids'], to: 'deploy', reason: 'r' }]; }), pinned)).toBe('pin');
    expect(code(mut((a) => { a.topics = [a.topics[1], { slug: 'deploy', place: 'body' }]; a.topics.splice(1, 1); a.merges = [{ from: ['deploy'], to: 'ids', reason: 'r' }]; a.consumed[0].to = 'ids'; a.changes = []; }), pinned)).toBe('pin');
    expect(code(good(), pinned)).toBe('ok');
  });

  it('merge: unknown source, into itself, twice, into nothing', () => {
    expect(code(mut((a) => { a.merges = [{ from: ['nope'], to: 'deploy', reason: 'r' }]; }))).toBe('merge');
    expect(code(mut((a) => { a.merges = [{ from: ['deploy'], to: 'deploy', reason: 'r' }]; }))).toBe('merge');
    expect(code(mut((a) => { a.topics = [a.topics[0]]; a.merges = [{ from: ['ids'], to: 'deploy', reason: 'r' }, { from: ['ids'], to: 'deploy', reason: 'r' }]; }))).toBe('merge');
    expect(code(mut((a) => { a.topics = [a.topics[0]]; a.merges = [{ from: ['ids'], to: 'ghost', reason: 'r' }]; }))).toBe('merge');
  });

  it('a merge leaves a redirect, and an older redirect follows it', () => {
    const v = validate(mut((a) => { a.topics = [a.topics[0]]; a.merges = [{ from: ['ids'], to: 'deploy', reason: 'одна тема' }]; }), ctxOf());
    expect(v.ok).toBe(true); if (!v.ok) return;
    expect(v.result.topics.filter((t) => t.redirectTo).map((t) => [t.slug, t.redirectTo])).toEqual([['ids', 'deploy'], ['old', 'deploy']]);
  });

  it('rules: from an entry of the tail only; a known rule is dropped silently; a conflict names an approved rule', () => {
    expect(code(mut((a) => { a.rules_new[0].source_hash = H(3); a.consumed[1].to = 'deploy'; }))).toBe('rules');
    const dup = validate(mut((a) => { a.rules_new[0].text = '  Старое   правило. '; }), ctxOf());
    expect(dup.ok && dup.result.rulesNew).toEqual([]);
    expect(code(mut((a) => { a.rule_conflicts = [{ rule_id: 'mr_x', new_text: 'Новое', source_ref: `entry:${H(2)}`, reason: 'r' }]; }))).toBe('rules');
    expect(code(mut((a) => { a.rule_conflicts = [{ rule_id: 'mr_a', new_text: 'Новое', source_ref: `entry:${H(2)}`, reason: 'r' }]; }))).toBe('ok');
  });

  it('source_ref: an entry of the journal, a topic, or a withdrawn entry', () => {
    expect(code(mut((a) => { a.changes[0].source_ref = `entry:${H(77)}`; }))).toBe('source_ref');
    expect(code(mut((a) => { a.changes[0].source_ref = 'topic:ghost'; }))).toBe('source_ref');
    expect(code(mut((a) => { a.changes[0].source_ref = `withdrawn:${H(5)}`; }))).toBe('source_ref');
    expect(code(mut((a) => { a.changes[0].source_ref = `entry:${H(3)}`; }))).toBe('ok');   // an older entry of the journal
    expect(code(mut((a) => { a.changes[0].source_ref = 'topic:ids'; }))).toBe('ok');
    expect(code(mut((a) => { delete a.changes[0].source_ref; }))).toBe('schema');
  });

  it('change_topic and change_before: the topic exists and the removed text is in it', () => {
    expect(code(mut((a) => { a.changes[0].topic = 'ghost'; }))).toBe('change_topic');
    expect(code(mut((a) => { a.changes[0].before = 'по средам'; }))).toBe('change_before');
  });

  it('a whole topic is dropped by a removed change with nothing after it', () => {
    const v = validate(mut((a) => { a.topics = [a.topics[0]]; a.changes.push({ kind: 'removed', topic: 'ids', before: 'UUID v7.', after: '', reason: 'устарело', source_ref: `entry:${H(1)}` }); }), ctxOf());
    expect(v.ok).toBe(true); if (!v.ok) return;
    expect(v.result.deleted).toEqual(['ids']);
    expect(v.result.topics.map((t) => t.slug)).toEqual(['deploy']);   // the redirect to it goes too
  });

  it('a removal of part of a topic does not drop the rest of it: the topic is dropped only when all of its text is removed', () => {
    // deploy is «Выкладка по пятницам. Делает Вера.»; only the first sentence is removed and the topic left out
    expect(code(mut((a) => { a.topics = [a.topics[1]]; a.changes = [{ kind: 'removed', topic: 'deploy', before: 'Выкладка по пятницам.', after: '', reason: 'устарело', source_ref: `entry:${H(1)}` }]; a.consumed[0].to = 'ids'; }))).toBe('topic_lost');
    // both sentences removed: the whole text is gone, the topic may go
    const all = validate(mut((a) => { a.topics = [a.topics[1]]; a.consumed[0].to = 'ids'; a.changes = [
      { kind: 'removed', topic: 'deploy', before: 'Выкладка по пятницам.', after: '', reason: 'устарело', source_ref: `entry:${H(1)}` },
      { kind: 'removed', topic: 'deploy', before: 'Делает Вера.', after: '', reason: 'устарело', source_ref: `entry:${H(1)}` }]; }), ctxOf());
    expect(all.ok && all.result.deleted).toEqual(['deploy']);
  });

  it('withdrawn_ignored: the removal must be on the withdrawn entry\'s topic', () => {
    const w = ctxOf({ withdrawn: [{ hash: H(5), text: '- 2026-02-01: Делает Вера.', to: 'deploy' }] });
    expect(code(mut((a) => { a.topics[1] = { slug: 'ids', text: 'UUID.' }; a.changes.push({ kind: 'removed', topic: 'ids', before: 'UUID v7.', after: 'UUID.', reason: 'не та тема', source_ref: `withdrawn:${H(5)}` }); }), w)).toBe('withdrawn_ignored');
  });

  it('a rule replacement the owner declined is not asked again: dropped silently', () => {
    const c = { ...ctxOf(), declinedConflicts: [{ ruleId: 'mr_a', sourceHash: H(2), text: 'Новое правило.' }] };
    const again = validate(mut((a) => { a.rule_conflicts = [{ rule_id: 'mr_a', new_text: 'Новое правило, другими словами.', source_ref: `entry:${H(2)}`, reason: 'r' }]; }), c);
    expect(again.ok && again.result.ruleConflicts).toEqual([]);
    const sameText = validate(mut((a) => { a.rule_conflicts = [{ rule_id: 'mr_a', new_text: 'новое  правило.', source_ref: `entry:${H(1)}`, reason: 'r' }]; }), c);
    expect(sameText.ok && sameText.result.ruleConflicts).toEqual([]);
    const other = validate(mut((a) => { a.rule_conflicts = [{ rule_id: 'mr_a', new_text: 'Совсем другое.', source_ref: `entry:${H(1)}`, reason: 'r' }]; }), c);
    expect(other.ok && other.result.ruleConflicts).toHaveLength(1);
  });

  it('repeat_restored: what the owner put back needs an entry dated on or after the restore', () => {
    const restored = [{ kind: 'removed', topic: 'deploy', before: 'по пятницам', after: '', restored_at: '2026-03-05T10:00:00.000Z' }];
    expect(code(good(), ctxOf({ restored_changes: restored }))).toBe('repeat_restored');
    const later = ctxOf({ restored_changes: restored, tail: [{ hash: H(1), date: '2026-03-06', text: '- 2026-03-06: Выкладка по вторникам.' }, { hash: H(2), date: '2026-03-06', text: E2 }] });
    expect(code(good(), later)).toBe('ok');
    const merged = ctxOf({ restored_changes: [{ kind: 'merged', topic: 'ids', before: '', after: 'deploy', restored_at: '2026-03-05T10:00:00.000Z' }] });
    expect(code(mut((a) => { a.topics = [a.topics[0]]; a.merges = [{ from: ['ids'], to: 'deploy', reason: 'r' }]; }), merged)).toBe('repeat_restored');
  });

  it('withdrawn_ignored: what came from an entry the owner took out goes', () => {
    const w = ctxOf({ withdrawn: [{ hash: H(5), text: '- 2026-02-01: Делает Вера.', to: 'deploy' }] });
    expect(code(good(), w)).toBe('withdrawn_ignored');
    expect(code(mut((a) => { a.changes.push({ kind: 'removed', topic: 'deploy', before: 'Делает Вера.', after: '', reason: 'запись снята', source_ref: `withdrawn:${H(5)}` }); }), w)).toBe('ok');
    // a target that was merged since is followed through the redirect
    const viaRedirect = ctxOf({ withdrawn: [{ hash: H(5), text: '- 2026-02-01: UUID.', to: 'old' }] });
    expect(code(good(), viaRedirect)).toBe('withdrawn_ignored');
    expect(code(mut((a) => { a.topics = [a.topics[0]]; a.merges = [{ from: ['ids'], to: 'deploy', reason: 'r' }]; }), viaRedirect)).toBe('ok');
    expect(code(good(), ctxOf({ withdrawn: [{ hash: H(5), text: 'x', to: 'superseded' }] }))).toBe('ok');
  });

  it('dispute: on a topic of the result, two different versions, not where the owner already answered', () => {
    const d = (topic: string, a = 'Без BOM.', b = 'С BOM.') => ({ topic, question: 'Нужен ли BOM?', a: { text: a, source_ref: `entry:${H(1)}` }, b: { text: b, source_ref: `entry:${H(2)}` } });
    expect(code(mut((a) => { a.disputes = [d('ghost')]; }))).toBe('dispute');
    expect(code(mut((a) => { a.disputes = [d('ids', 'Одно.', ' одно. ')]; }))).toBe('dispute');
    const answered = ctxOf({ dispute_answers: [{ topic: 'ids', choice: 'a', note: '' }] });
    expect(code(mut((a) => { a.disputes = [d('ids')]; a.answers_applied = ['ids']; a.topics[1] = { slug: 'ids', text: 'UUID v7, решено.' }; }), answered)).toBe('dispute');
    const ok = validate(mut((a) => { a.disputes = [d('ids')]; }), ctxOf());
    expect(ok.ok && ok.result.topics.find((t) => t.slug === 'ids')!.disputed).toMatchObject({ question: 'Нужен ли BOM?', answer: null });
  });

  it('answer_ignored: every owner answer is applied, with the topic text given', () => {
    const answered = ctxOf({ dispute_answers: [{ topic: 'ids', choice: 'b', note: 'так решили' }] });
    expect(code(good(), answered)).toBe('answer_ignored');
    expect(code(mut((a) => { a.answers_applied = ['ids']; }), answered)).toBe('answer_ignored');   // no new text
    expect(code(mut((a) => { a.answers_applied = ['deploy']; }))).toBe('answer_ignored');   // no such answer
    const v = validate(mut((a) => { a.answers_applied = ['ids']; a.topics[1] = { slug: 'ids', text: 'UUID v7 (ответ владельца).' }; }), answered);
    expect(v.ok && v.result.topics.find((t) => t.slug === 'ids')!.disputed).toBeNull();
  });

  it('a change on a topic of several entries must say where its text came from; the only entry of a topic needs no word', () => {
    // deploy holds entries H(3) and H(4), ids only H(6); the provenance is the version the pass started from
    const withBase = (c: ValidateCtx) => ({ ...c, consumedBase: { [H(3)]: 'deploy', [H(4)]: 'deploy', [H(6)]: 'old' }, journalHashes: new Set([...c.journalHashes, H(4), H(6)]) });
    const v = validate(mut((a) => { a.changes[0].from = [H(3)]; }), withBase(ctxOf()));
    expect(v.ok && v.result.changes[0]!.from_hashes).toEqual([H(3)]);
    // without `from`, two entries in the topic and no entry holding the text word for word: not accepted
    expect(code(good(), withBase(ctxOf()))).toBe('change_from');
    // ... unless an entry holds the removed text word for word: that entry is the source
    const texts = new Map([[H(3), '- 2026-02-01: Выкладка по пятницам.'], [H(4), '- 2026-02-01: Делает Вера.']]);
    const verbatim = validate(good(), { ...withBase(ctxOf()), entryTexts: texts });
    expect(verbatim.ok && verbatim.result.changes[0]!.from_hashes).toEqual([H(3)]);
    // the only entry of a topic (through the redirect old → ids) is taken as the source
    const only = validate(mut((a) => { a.changes = [{ kind: 'removed', topic: 'ids', before: 'UUID v7.', after: 'UUID v4.', reason: 'сменилось', source_ref: `entry:${H(1)}` }]; a.topics[1] = { slug: 'ids', text: 'UUID v4.' }; }), withBase(ctxOf()));
    expect(only.ok && only.result.changes[0]!.from_hashes).toEqual([H(6)]);
    // an entry that never went into that topic cannot be named
    expect(code(mut((a) => { a.changes[0].from = [H(6)]; }), withBase(ctxOf()))).toBe('change_from');
  });

  it('restoredFrom: only the provenance recorded with the change ties a restored text to a withdrawn entry', () => {
    expect(restoredFrom({ from: [H(4)] }, { hash: H(3) })).toBe(false);
    expect(restoredFrom({ from: [H(3), H(4)] }, { hash: H(3) })).toBe(true);
    expect(restoredFrom({ from: [] }, { hash: H(3) })).toBe(false);
    expect(restoredFrom({}, { hash: H(3) })).toBe(false);
  });

  it('sourcesOf: without the model\'s word, only an entry that holds the removed text word for word is its source', () => {
    const e = (n: number, text: string) => ({ hash: H(n), text: `- 2026-03-02: ${text}` });
    expect(sourcesOf('Выкладка по пятницам.', [e(1, 'Выкладка по пятницам.'), e(2, 'Склад в Твери.')])).toEqual([H(1)]);
    expect(sourcesOf('по понедельникам', [e(3, 'Склад в Твери закрыт по субботам.'), e(4, 'Склад в Твери закрыт по понедельникам.')])).toEqual([H(4)]);
    // a retelling, or a line joining two facts, is unknown: no guess by shared words
    expect(sourcesOf('Выкладка по пятницам.', [e(5, 'Релизы выкладываем по пятницам после обеда.'), e(6, 'Склад находится в Твери.')])).toEqual([]);
    expect(sourcesOf('Релизы по пятницам через GitHub Actions.', [e(7, 'Релизы выкладываем по пятницам после обеда.'), e(8, 'Релизы выкладываем через GitHub Actions.')])).toEqual([]);
  });

  it('the JSON schema the model is held to is the zod schema', () => {
    expect(compressAnswer.safeParse(good()).success).toBe(true);
  });
});

describe('memory pass: size limits', () => {
  it('a body over its limit gets a second attempt; still over: accepted with a warning and a notification', async () => {
    const m = memTeam();
    m.db.setSetting('memory.body_max_project', '1000');
    m.note('Короткая запись.');
    await goLive(m);
    m.note('Длинная запись про выдуманные чайники.');
    const big = 'ч'.repeat(1500);
    const answer = (input: PassInput) => ({ output: plainAnswer(input, { topics: [{ slug: 'notes', text: big }] }) });
    m.model.answers.push(answer, answer);
    const r = await m.comp.run('project', m.p.id, { trigger: 'now' });
    expect(r.status).toBe('live');
    expect(m.model.calls.at(-1)!.input.retry).toEqual({ body_chars: 1500, body_max: 1000 });
    const v = m.team.memory.version(r.versionId)!;
    expect(v.notes).toEqual(['основное больше лимита: 1500 из 1000 знаков']);
    expect(v.costUsd).toBeCloseTo(0.2);
    expect(m.team.events().filter((e) => e.type === 'memory.limit')).toHaveLength(1);
  });

  it('a second attempt that fits is the one taken; an index over its maximum is a warning', async () => {
    const m = memTeam();
    m.db.setSetting('memory.body_max_project', '1000'); m.db.setSetting('memory.index_max', '5');
    m.note('Запись один.');
    await goLive(m);
    m.note('Запись два.');
    const many = Array.from({ length: 6 }, (_, i) => ({ slug: `t${i}`, title: `Тема ${i}`, summary: 'выдумано', place: 'index', text: 'текст' }));
    m.model.answers.push((input) => ({ output: plainAnswer(input, { topics: [{ slug: 'notes', text: 'ч'.repeat(1200) }] }) }));
    m.model.answers.push((input) => ({ output: plainAnswer(input, { topics: [{ slug: 'notes', text: 'коротко' }, ...many] }) }));
    const r = await m.comp.run('project', m.p.id, { trigger: 'now' });
    expect(r.status).toBe('live');
    expect(m.team.memory.topics('project', m.p.id).find((t) => t.slug === 'notes')!.text).toBe('коротко');
    expect(m.team.memory.version(r.versionId)!.notes).toEqual(['тем в индексе больше лимита: 6 из 5']);
  });
});

describe('the JSON schema handed to Claude Code', () => {
  it('has no draft 2020-12 $schema line, which the CLI refuses (the first live pass failed on it)', async () => {
    const { COMPRESS_JSON_SCHEMA } = await import('../src/memory/schema.js');
    expect(COMPRESS_JSON_SCHEMA).not.toHaveProperty('$schema');
    expect(JSON.stringify(COMPRESS_JSON_SCHEMA)).not.toContain('2020-12');
    expect(COMPRESS_JSON_SCHEMA).toMatchObject({ type: 'object', required: expect.arrayContaining(['topics']) });
  });
});
