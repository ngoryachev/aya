// A team with one invented project and a compressor whose model is scripted, for the memory tests.
import { createProject } from '../src/seed.js';
import { MemoryCompressor } from '../src/memory/compress.js';
import type { PassInput } from '../src/memory/schema.js';
import { FakeCompressModel, makeTeam, plainAnswer } from './fakes.js';

/** Today at hh:mm, server time. */
export const at = (hh: number, mm = 0, dayShift = 0) => { const d = new Date(); d.setDate(d.getDate() + dayShift); d.setHours(hh, mm, 0, 0); return d.getTime(); };

export function memTeam(o: { clock?: number } = {}) {
  const c = makeTeam();
  const p = createProject(c.team, { name: 'Выдуманный магазин', goal: 'Продавать выдуманные чайники', executor: 'fake', start: false });
  const pm = c.team.pm(p.id)!; const dev = c.team.agentsByRole(p.id, 'developer')[0]!;
  const model = new FakeCompressModel();
  let clock = o.clock ?? at(5);
  const comp = new MemoryCompressor(c.team, model, { defaultModel: 'test-model', clock: () => clock });
  c.team.memory.compressor = comp;
  const asPm = { kind: 'agent' as const, id: pm.id };
  const note = (text: string, topic: string | null = null, scope: 'project' | 'agent' = 'project', id = scope === 'project' ? p.id : dev.id) => c.team.appendMemory(scope, id, text, asPm, topic);
  return {
    ...c, p, pm, dev, model, comp, note,
    setClock: (ms: number) => { clock = ms; }, tick: (ms: number) => { clock += ms; },
    project: () => c.team.project(p.id),
  };
}

/** Takes the entry whose text has `part` from the input of a pass. */
export const hashOf = (input: PassInput, part: string) => { const e = input.tail.find((x) => x.text.includes(part)); if (!e) throw new Error(`no entry with «${part}»`); return e.hash; };
export const NONE = { rules_new: [], changes: [], merges: [], disputes: [], answers_applied: [], rule_conflicts: [] };

/** The first pass of a section and the owner's look at its rules: the section is live after it. */
export async function goLive(m: ReturnType<typeof memTeam>, scope: 'project' | 'agent' = 'project', id = scope === 'project' ? m.p.id : m.dev.id, answer?: (input: PassInput) => unknown) {
  m.model.answers.push((input) => ({ output: answer ? answer(input) : plainAnswer(input) }));
  const r = await m.comp.run(scope, id, { trigger: 'now' });
  if (r.status !== 'proposed') throw new Error(`first pass: ${r.status} ${r.reason ?? ''}`);
  await m.team.memory.review(scope, id);
  return r;
}
