import { describe, expect, it } from 'vitest';
import { createHttpApp, ensureToken } from '../src/http.js';
import { changeItems } from '../src/changes.js';
import { plainAnswer } from './fakes.js';
import { at, goLive, memTeam, NONE } from './memory-fixture.js';

// every record here is invented
function setup(o: { clock?: number } = {}) {
  const m = memTeam(o);
  const app = createHttpApp(m.team, m.runtime);
  const token = ensureToken(m.team);
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await app.request(`/api${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json() as any };
  };
  return { ...m, app, call };
}

describe('memory in the console', () => {
  it('the rules review: edit, remove, add own, confirm; the state shows the proposal and then the live version', async () => {
    const m = setup();
    m.note('Владелец: релизы по средам.'); m.note('Владелец: писать заказчику до 18:00.'); m.note('Выкладка по пятницам.');
    expect((await m.call('POST', `/memory/project/${m.p.id}/compress`, {})).json).toMatchObject({ status: 'rejected', reason: expect.stringMatching(/^schema/) });
    let st = (await m.call('GET', `/memory/project/${m.p.id}`)).json;
    expect(st).toMatchObject({ status: 'none' });   // the scripted model gave nothing: rejected
    m.model.answers.push((input) => ({ output: {
      topics: [{ slug: 'deploy', title: 'Выкладка', summary: 's', place: 'body', text: 'По пятницам.' }],
      consumed: input.tail.map((e) => ({ hash: e.hash, to: e.text.includes('Владелец') ? 'rule' : 'deploy' })), ...NONE,
      rules_new: input.tail.filter((e) => e.text.includes('Владелец')).map((e) => ({ text: e.text.replace(/^- \S+ Владелец: /, ''), source_hash: e.hash })),
    } }));
    expect((await m.call('POST', `/memory/project/${m.p.id}/compress`, {})).json).toMatchObject({ status: 'proposed' });
    st = (await m.call('GET', `/memory/project/${m.p.id}`)).json;
    expect(st).toMatchObject({ status: 'review', live: null, proposed: { topics: [{ slug: 'deploy' }] }, blocked: 'ждёт просмотра правил владельцем' });
    const wed = st.rules.find((r: any) => r.text.includes('средам')); const late = st.rules.find((r: any) => r.text.includes('18:00'));
    expect((await m.call('PATCH', `/memory-rules/${wed.id}`, { text: 'Релизы только по средам.' })).json.text).toBe('Релизы только по средам.');
    expect((await m.call('PATCH', `/memory-rules/${late.id}`, { status: 'removed' })).json.status).toBe('removed');
    expect((await m.call('POST', `/memory/project/${m.p.id}/rules`, { text: 'Своё правило владельца.' })).status).toBe(201);
    expect((await m.call('POST', `/memory/project/${m.p.id}/compress`, {})).status).toBe(409);
    expect((await m.call('POST', `/memory/project/${m.p.id}/rules/review`, {})).json).toMatchObject({ fresh: false });
    st = (await m.call('GET', `/memory/project/${m.p.id}`)).json;
    expect(st.status).toBe('live');
    expect(st.rules.map((r: any) => [r.text, r.status, r.origin])).toEqual(expect.arrayContaining([['Релизы только по средам.', 'approved', 'model'], ['Своё правило владельца.', 'approved', 'owner']]));
    // the removed rule's entry is back in the tail
    expect(st.tail.map((e: any) => e.text)).toEqual([expect.stringContaining('18:00')]);
    expect((await m.call('POST', `/memory/project/${m.p.id}/rules/review`, {})).status).toBe(409);
    expect(m.team.events().filter((e) => e.type.startsWith('memory.') && e.actorKind === 'owner').map((e) => e.type)).toEqual(expect.arrayContaining(['memory.rule_edited', 'memory.rule_removed', 'memory.rule_added', 'memory.reviewed']));
  });

  it('pin, version restore, change restore, dispute answer, rule conflict', async () => {
    // the owner's restore is stamped by the real clock: the passes must come before it at any hour the test runs
    const m = setup({ clock: Math.min(at(5), Date.now() - 60 * 60_000) });
    m.note('Владелец: релизы по средам.'); m.note('Выкладка по пятницам.');
    await goLive(m, 'project', m.p.id, (input) => ({
      topics: [{ slug: 'deploy', title: 'Выкладка', summary: 's', place: 'body', text: 'Выкладка по пятницам.' }],
      consumed: input.tail.map((e) => ({ hash: e.hash, to: e.text.includes('Владелец') ? 'rule' : 'deploy' })), ...NONE,
      rules_new: [{ text: 'Релизы по средам.', source_hash: input.tail.find((e) => e.text.includes('Владелец'))!.hash }],
    }));
    const first = m.team.memory.live('project', m.p.id)!;
    expect((await m.call('POST', `/memory/project/${m.p.id}/topics/deploy/pin`, { pin: 'index' })).json).toMatchObject({ pin: 'index', place: 'index' });
    expect((await m.call('POST', `/memory/project/${m.p.id}/topics/ghost/pin`, { pin: 'body' })).status).toBe(404);
    m.note('Выкладка по вторникам.'); m.note('Владелец: релизы по четвергам.');
    const rule = m.team.memory.rules('project', m.p.id, ['approved'])[0]!;
    m.model.answers.push((input) => ({ output: {
      topics: [{ slug: 'deploy', text: 'Выкладка по вторникам.' }], consumed: input.tail.map((e) => ({ hash: e.hash, to: 'deploy' })), ...NONE,
      changes: [{ kind: 'removed', topic: 'deploy', before: 'по пятницам', after: 'по вторникам', reason: 'сменилось', source_ref: `entry:${input.tail[0]!.hash}` }],
      disputes: [{ topic: 'deploy', question: 'Кто выкладывает?', a: { text: 'Вера.', source_ref: 'topic:deploy' }, b: { text: 'Олег.', source_ref: `entry:${input.tail[0]!.hash}` } }],
      rule_conflicts: [{ rule_id: rule.id, new_text: 'Релизы по четвергам.', source_ref: `entry:${input.tail[1]!.hash}`, reason: 'новое указание' }],
    } }));
    expect((await m.call('POST', `/memory/project/${m.p.id}/compress`, {})).json).toMatchObject({ status: 'live' });
    let st = (await m.call('GET', `/memory/project/${m.p.id}`)).json;
    expect(st.topics[0]).toMatchObject({ slug: 'deploy', pin: 'index', place: 'index', text: 'Выкладка по вторникам.' });
    expect(st.conflicts).toMatchObject([{ text: 'Релизы по четвергам.', old: 'Релизы по средам.' }]);
    // the dispute
    expect((await m.call('POST', `/memory/project/${m.p.id}/disputes/deploy/answer`, { choice: 'a', note: 'Вера' })).json.disputed.answer).toMatchObject({ choice: 'a', note: 'Вера' });
    expect((await m.call('POST', `/memory/project/${m.p.id}/disputes/deploy/answer`, { choice: 'c' })).status).toBe(400);
    // the conflict, declined
    expect((await m.call('POST', `/memory-rules/${st.conflicts[0].id}/conflict`, { accept: false })).json.status).toBe('removed');
    expect(m.team.memory.rule(rule.id).status).toBe('approved');
    // the change log, and putting a change back
    const changes = (await m.call('GET', `/memory/project/${m.p.id}/changes`)).json.changes;
    const removal = changes.find((c: any) => c.kind === 'removed');
    expect(changes.map((c: any) => c.kind).sort()).toEqual(['disputed', 'removed']);
    expect((await m.call('POST', `/memory-changes/${changes.find((c: any) => c.kind === 'disputed').id}/restore`, {})).status).toBe(409);
    const back = (await m.call('POST', `/memory-changes/${removal.id}/restore`, {})).json;
    expect(back.restoredAt).toBeTruthy();
    expect(m.team.memory.topics('project', m.p.id)[0]!.text).toBe('Выкладка по пятницам.');
    expect((await m.call('POST', `/memory-changes/${removal.id}/restore`, {})).status).toBe(409);
    // versions, one read, and restoring the first live one; the pin of now stays
    const versions = (await m.call('GET', `/memory/project/${m.p.id}/versions`)).json.versions;
    expect(versions.map((v: any) => [v.by, v.status])).toEqual([['owner', 'live'], ['model', 'superseded'], ['model', 'superseded']]);
    expect((await m.call('GET', `/memory/project/${m.p.id}/versions/${first.id}`)).json.snapshot.topics[0].text).toBe('Выкладка по пятницам.');
    expect((await m.call('POST', `/memory/project/${m.p.id}/versions/${versions[0].id}/restore`, {})).status).toBe(409);
    const restored = (await m.call('POST', `/memory/project/${m.p.id}/versions/${first.id}/restore`, {})).json;
    expect(restored).toMatchObject({ by: 'restore', status: 'live', baseVersionId: first.id });
    st = (await m.call('GET', `/memory/project/${m.p.id}`)).json;
    expect(st.topics[0]).toMatchObject({ pin: 'index', place: 'index', disputed: null });
    expect(st.live.id).toBe(restored.id);
  });

  it('a journal the owner edits marks the withdrawn entries, for the project and for an agent', async () => {
    const m = setup();
    m.note('Делает Вера.'); m.note('Выкладка по пятницам.');
    m.note('Личное: чай без сахара.', null, 'agent');
    await goLive(m); await goLive(m, 'agent');
    const without = m.project().memory.split('\n').filter((l) => !l.includes('Вера')).join('\n');
    expect((await m.call('PATCH', `/projects/${m.p.id}`, { memory: `${without}\n- 2026-03-01: Делает Олег.` })).status).toBe(200);
    expect(m.team.memory.section('project', m.p.id).withdrawn).toMatchObject([{ text: expect.stringContaining('Делает Вера.'), to: 'notes' }]);
    expect(m.team.memory.tail('project', m.p.id).map((e) => e.text)).toEqual(['- 2026-03-01: Делает Олег.']);
    expect((await m.call('PATCH', `/agents/${m.dev.id}/memory`, { memory: '' })).status).toBe(200);
    expect(m.team.memory.section('agent', m.dev.id).withdrawn).toHaveLength(1);
    const st = (await m.call('GET', `/memory/agent/${m.dev.id}`)).json;
    expect(st.section.withdrawn).toHaveLength(1);
    expect(st.blocked).toBeNull();   // nothing in the journal, but a withdrawn entry to take out
  });

  it('settings are checked; the report lists every section with its sizes and spend; reads have an ETag', async () => {
    const m = setup();
    expect((await m.call('GET', '/memory/settings')).json).toMatchObject({ mode: 'compressed', compressAt: '04:00', tailMax: 20000, bodyMaxProject: 20000, bodyMaxAgent: 10000, indexMax: 25, maxUsdPass: 3, maxUsdDay: 30, compressModel: '' });
    for (const bad of [{ mode: 'half' }, { compressAt: '4:00' }, { compressAt: '25:00' }, { tailMax: 10 }, { indexMax: 2 }, { maxUsdDay: 0 }, { other: 1 }]) expect((await m.call('PUT', '/memory/settings', bad)).status, JSON.stringify(bad)).toBe(400);
    expect((await m.call('PUT', '/memory/settings', { mode: 'full', compressAt: '03:30', maxUsdPass: 1.5, compressModel: 'some-model' })).json).toMatchObject({ mode: 'full', compressAt: '03:30', maxUsdPass: 1.5, compressModel: 'some-model' });
    expect(m.db.setting('memory.compress_at')).toBe('03:30');
    expect(changeItems(m.team, { table: 'settings', id: 'memory.mode', cols: {} })).toEqual([{ kind: 'meta', id: 'memory.mode', projectId: null }]);
    await m.call('PUT', '/memory/settings', { mode: 'compressed', compressModel: '' });
    m.note('Запись проекта.'); m.note('Запись агента.', null, 'agent');
    await goLive(m);
    m.model.answers.push((input) => ({ output: plainAnswer(input), cost: 0.25 }));
    await m.comp.run('agent', m.dev.id, { trigger: 'now' });
    const r = (await m.call('GET', '/memory-report')).json;
    expect(r.spentToday).toBeCloseTo(0.35);
    expect(r.sections.map((s: any) => [s.scope, s.status])).toEqual([['project', 'live'], ['agent', 'review']]);
    expect(r.sections[0]).toMatchObject({ bodyChars: expect.any(Number), rulesChars: 0, topics: 1, tailEntries: 0, journalChars: m.project().memory.length, bodyMax: 20000 });
    expect(r.sections[1]).toMatchObject({ spentToday: 0.25, bodyMax: 10000 });
    const first = await m.app.request(`/api/memory/project/${m.p.id}`, { headers: { authorization: `Bearer ${ensureToken(m.team)}` } });
    const again = await m.app.request(`/api/memory/project/${m.p.id}`, { headers: { authorization: `Bearer ${ensureToken(m.team)}`, 'if-none-match': first.headers.get('etag')! } });
    expect(again.status).toBe(304);
    // a write to a memory table tells the console which project it is about
    const rule = m.team.memory.addRule('agent', m.dev.id, 'Правило агента.');
    expect(changeItems(m.team, { table: 'memory_rules', id: rule.id, cols: { text: 'x' } })).toEqual([{ kind: 'meta', id: 'memory', projectId: m.p.id }]);
    expect((await m.call('GET', '/memory/robot/x')).status).toBe(400);
  });
});
