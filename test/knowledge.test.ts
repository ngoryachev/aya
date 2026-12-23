import { describe, expect, it } from 'vitest';
import { makeTeam } from './fakes.js';
import { createPersona, createProject } from '../src/seed.js';

/** A team with one project, where the owner has rejected a message of the PM and written a note to the tech lead. */
async function taught() {
  const c = makeTeam();
  const project = createProject(c.team, { name: 'Демо', goal: 'Сделать сервис', executor: 'fake', start: false });
  const pm = c.team.pm(project.id)!; const lead = c.team.lead(project.id)!;
  const anna = createPersona(c.team, { name: 'Анна' });
  c.team.gateway.setContact(pm.id, anna.id, 'approved');
  const m = await c.team.gateway.submit({ agentId: pm.id, personaId: anna.id, kind: 'question', text: 'Анна, сборка 26 готова. Проверь так-то и так-то.' });
  c.team.gateway.reject(m.id, 'Не пиши специалисту, что и как проверять.');
  c.team.emit({ type: 'intervention.note', projectId: project.id, actor: { kind: 'owner' }, summary: 'note', payload: { agentId: lead.id, text: 'Сборки запускай сам, меня не спрашивай.' } });
  const seen: string[] = [];
  const answer = (rules: unknown) => { c.team.knowledge.think = async (_system, prompt) => { seen.push(prompt); return `Вот правила:\n${JSON.stringify(rules)}`; }; };
  const prompt = (agent: typeof pm) => c.runtime.systemPrompt(agent, c.team.role(agent.roleId), c.team.project(project.id));
  return { c, project, pm, lead, seen, answer, prompt };
}

describe('learning from the owner', () => {
  it('takes rules out of the feedback: for everyone and for a role', async () => {
    const { c, project, pm, lead, seen, answer, prompt } = await taught();
    answer([
      { scope: 'all', role: null, text: 'Не давай людям непрошеных советов в сообщениях.', basis: [1] },
      { scope: 'role', role: 'techlead', text: 'Сборки для проверки запускай сам, без вопроса владельцу.', basis: [2] },
      { scope: 'role', role: 'no-such-role', text: 'Правило для несуществующей роли.', basis: [] },
      { scope: 'all', text: 'коротко' },
    ]);
    const r = await c.team.knowledge.learn();
    expect(r.read).toBe(2); expect(r.added).toHaveLength(2);
    expect(seen[0]).toContain('Не пиши специалисту, что и как проверять.');
    expect(seen[0]).toContain('Сборки запускай сам, меня не спрашивай.');
    expect(seen[0]).toContain('роль агента: techlead');
    const [forRole] = c.team.knowledge.list().filter((k) => k.scope === 'role');
    expect(forRole).toMatchObject({ roleId: lead.roleId, projectId: project.id, status: 'active' });
    expect(forRole!.basis).toContain('Сборки запускай сам');
    // every agent reads the common rule, only the role reads its own
    expect(prompt(pm)).toContain('Не давай людям непрошеных советов');
    expect(prompt(lead)).toContain('Не давай людям непрошеных советов');
    expect(prompt(lead)).toContain('Сборки для проверки запускай сам');
    expect(prompt(pm)).not.toContain('Сборки для проверки запускай сам');
  });

  it('reads each piece of feedback once and does not ask the model when there is nothing new', async () => {
    const { c, seen, answer } = await taught();
    answer([{ scope: 'all', text: 'Не давай людям непрошеных советов в сообщениях.', basis: [1] }]);
    await c.team.knowledge.learn();
    expect((await c.team.knowledge.learn()).read).toBe(0);
    expect(seen).toHaveLength(1);
    expect(c.team.knowledge.status().lastResult).toContain('не было');
  });

  it('keeps the feedback for the next pass when the model fails', async () => {
    const { c, answer } = await taught();
    c.team.knowledge.think = async () => { throw new Error('нет связи'); };
    await expect(c.team.knowledge.learn()).rejects.toThrow('нет связи');
    answer([{ scope: 'all', text: 'Не давай людям непрошеных советов в сообщениях.', basis: [1] }]);
    expect((await c.team.knowledge.learn()).added).toHaveLength(1);
  });

  it('learns by the clock of the last pass, so a restart of the service does not put it off', async () => {
    const { c, answer, seen } = await taught();
    answer([]);
    c.team.db.setSetting('learn.last_run', new Date(Date.now() - 30 * 60_000).toISOString());
    c.team.knowledge.start(3_600_000, 5); await new Promise((r) => setTimeout(r, 40));
    expect(seen).toHaveLength(0);   // half an hour ago: not yet
    c.team.db.setSetting('learn.last_run', new Date(Date.now() - 61 * 60_000).toISOString());
    await new Promise((r) => setTimeout(r, 40)); c.team.knowledge.stop();
    expect(seen).toHaveLength(1);   // over an hour ago: the pass ran, once
  });

  it('lets the owner rewrite a rule: agents read the new text and the learner sees it as already written', async () => {
    const { c, pm, seen, answer, prompt } = await taught();
    answer([{ scope: 'all', text: 'Всегда пиши людям про сборку 26.', basis: [1] }]);
    const [k] = (await c.team.knowledge.learn()).added;
    expect(() => c.team.knowledge.edit(k!.id, 'коротко')).toThrow(/от 10 до 500/);
    c.team.knowledge.edit(k!.id, '  Сообщая людям о сборке, называй её номер.  ');
    expect(c.team.knowledge.get(k!.id)).toMatchObject({ text: 'Сообщая людям о сборке, называй её номер.', status: 'active', scope: 'all' });
    expect(prompt(pm)).toContain('называй её номер');
    expect(prompt(pm)).not.toContain('сборку 26');
    c.team.db.setSetting('learn.cursor', '0');
    answer([]); await c.team.knowledge.learn();
    expect(seen.at(-1)).toContain('называй её номер');
  });

  it('lets the owner take a rule back with a reason, and tells the learner about it', async () => {
    const { c, pm, project, seen, answer, prompt } = await taught();
    answer([{ scope: 'all', text: 'Всегда пиши людям про сборку 26.', basis: [1] }]);
    const [k] = (await c.team.knowledge.learn()).added;
    expect(() => c.team.knowledge.revert(k!.id, 'потому что')).toThrow(/причина/);
    c.team.knowledge.revert(k!.id, 'project_specific');
    expect(prompt(pm)).not.toContain('сборку 26');
    // the same rule is not learnt again, and the next pass sees why it was taken back
    c.team.emit({ type: 'intervention.note', projectId: project.id, actor: { kind: 'owner' }, summary: 'note', payload: { agentId: pm.id, text: 'Ещё замечание.' } });
    expect((await c.team.knowledge.learn()).added).toHaveLength(0);
    expect(seen[1]).toContain('Всегда пиши людям про сборку 26. — причина: Относится только к одному проекту');
    c.team.knowledge.restore(k!.id);
    expect(prompt(pm)).toContain('сборку 26');
  });

  it('carries the setup to another machine without the projects', async () => {
    const { c, lead, answer } = await taught();
    answer([{ scope: 'role', role: 'techlead', text: 'Сборки для проверки запускай сам, без вопроса владельцу.', basis: [2] }, { scope: 'all', text: 'Отменённое правило для всех проектов.', basis: [1] }]);
    const added = (await c.team.knowledge.learn()).added;
    c.team.knowledge.revert(added[1]!.id, 'misread');
    c.team.setGlobalMemory('Людям пишем коротко.');
    c.team.db.update('roles', lead.roleId, { memory: 'Память техлида.', prompt: 'Ты техлид. Делай по-моему.' });
    c.team.gateway.addLesson({ scope: 'all', text: 'Обращайся по имени.' });
    c.team.gateway.addLesson({ scope: 'persona', scopeId: c.team.personas().find((p) => p.name === 'Анна')!.id, text: 'С Анной на «ты».' });
    c.team.decisions.setLevel(lead.roleId, 'infra', 2);
    const file = JSON.parse(JSON.stringify(c.team.knowledge.exportSetup()));
    expect(JSON.stringify(file)).not.toContain('Демо');

    const other = makeTeam();
    const n = other.team.knowledge.importSetup(file);
    expect(n).toMatchObject({ globalMemory: 1, roleMemory: 1, rolePrompts: 1, knowledge: 2, lessons: 1, lessonsWithoutPerson: 1, autonomy: 1 });
    // the lesson about a person lands once that person is known here
    const anna = createPersona(other.team, { name: 'Анна' });
    expect(other.team.knowledge.importSetup(file)).toMatchObject({ lessons: 1, lessonsWithoutPerson: 0 });
    expect(other.team.gateway.lessons().find((l) => l.scope === 'persona')).toMatchObject({ scopeId: anna.id, text: 'С Анной на «ты».' });
    const role = other.team.db.one<{ id: string; memory: string; prompt: string }>('roles', "name = 'techlead'")!;
    expect(role).toMatchObject({ memory: 'Память техлида.', prompt: 'Ты техлид. Делай по-моему.' });
    expect(other.team.globalMemory()).toBe('Людям пишем коротко.');
    expect(other.team.knowledge.rules('role', role.id)).toContain('Сборки для проверки запускай сам');
    expect(other.team.knowledge.rules('all')).toBe('');   // the reverted rule arrives reverted
    expect(other.team.decisions.level(role.id, 'infra')).toBe(2);
    // loading the same file again adds nothing
    expect(other.team.knowledge.importSetup(file)).toMatchObject({ globalMemory: 0, roleMemory: 0, rolePrompts: 0, knowledge: 0, lessons: 0, lessonsWithoutPerson: 0 });
    expect(() => other.team.knowledge.importSetup({ format: 'other' } as never)).toThrow(/aya-setup/);
  });
  it('keeps what is learnt in an isolated project inside it, and does not give it the rules learnt elsewhere', async () => {
    const { c, project, pm, seen, prompt } = await taught();
    const own = createProject(c.team, { name: 'Своё', goal: 'Личные дела', executor: 'fake', isolated: true, team: [{ alias: 'Рита', role: 'pm' }], start: false });
    const rita = c.team.agents(own.id)[0]!;
    c.team.emit({ type: 'intervention.note', projectId: own.id, actor: { kind: 'owner' }, summary: 'note', payload: { agentId: rita.id, text: 'По субботам мне не пиши.' } });
    // the model is asked twice, and each time sees only the feedback of its own side
    c.team.knowledge.think = async (system, p) => {
      seen.push(p);
      return p.includes('По субботам') ? JSON.stringify([{ scope: 'all', text: 'Не пиши владельцу по субботам.', basis: [1] }]) : JSON.stringify([{ scope: 'all', text: 'Не давай людям непрошеных советов в сообщениях.', basis: [1] }]);
    };
    const r = await c.team.knowledge.learn();
    expect(r.read).toBe(3); expect(r.added).toHaveLength(2);
    expect(seen).toHaveLength(2);
    const ownPass = seen.find((p) => p.includes('По субботам'))!; const commonPass = seen.find((p) => !p.includes('По субботам'))!;
    expect(ownPass).not.toContain('Не пиши специалисту'); expect(commonPass).toContain('Не пиши специалисту');
    // asked to be for everyone, the rule of the isolated project stays in it
    expect(c.team.knowledge.list().find((k) => k.text.includes('субботам'))).toMatchObject({ scope: 'project', projectId: own.id, roleId: null });
    const ritaPrompt = c.runtime.systemPrompt(rita, c.team.role(rita.roleId), c.team.project(own.id));
    expect(ritaPrompt).toContain('Не пиши владельцу по субботам');
    expect(ritaPrompt).not.toContain('Не давай людям непрошеных советов');   // learnt elsewhere
    expect(prompt(pm)).not.toContain('субботам');   // the PM of the other project, of the same role, does not get it
    expect(prompt(pm)).toContain('Не давай людям непрошеных советов');
    // the owner's own memory reaches everyone, the isolated project too
    c.team.setGlobalMemory('Пиши коротко.');
    expect(c.runtime.systemPrompt(rita, c.team.role(rita.roleId), c.team.project(own.id))).toContain('Пиши коротко.');
    // a project rule does not travel to another machine with the setup
    expect(JSON.stringify(c.team.knowledge.exportSetup())).not.toContain('субботам');
    expect(project.isolated).toBe(false);
  });
});
