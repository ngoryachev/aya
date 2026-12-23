import { newId, now } from './db.js';
import { OWNER, SYSTEM, TeamError, type Team } from './team.js';
import type { Decision, Knowledge, Message, Role, StyleLesson } from './types.js';
import { builtinPrompt } from './seed.js';

/**
 * What the owner taught one team is worth to every team. Feedback lives where it was given: a rejected message, a
 * note to an agent, a changed decision of one project. On a timer the learner reads the new feedback, takes out of
 * it what does not depend on the project and writes it down as a rule: for every agent, or for one role in every
 * project. Nothing waits for approval; the owner looks through what was learnt and takes back what was learnt wrong,
 * naming the reason. The reasons teach the learner in turn.
 */
export const REVERT_REASONS: Record<string, string> = {
  project_specific: 'Относится только к одному проекту',
  one_off: 'Разовый случай, не правило',
  misread: 'Неверно понял меня',
  too_broad: 'Слишком широко обобщено',
  wrong_scope: 'Не та область: роль или «для всех»',
  duplicate: 'Такое правило уже есть',
  outdated: 'Больше не актуально',
};

const SYSTEM_PROMPT = `Ты разбираешь обратную связь владельца командам агентов и вытаскиваешь из неё правила, которые не зависят от проекта. Правила попадут в память всех будущих команд, поэтому ошибка здесь дорогая: лучше пропустить, чем записать лишнее.

Как отбирать:
- Правило берётся только из слов и действий владельца. Ничего не домысливай и не добавляй от себя.
- Правило должно быть верным в любом проекте. В нём нет названий проектов, задач, тикетов, веток, сборок, продуктов и имён людей.
- Разовое указание по конкретной ситуации («слей этот PR», «напиши Анне про сборку») правилом не является: пропусти его.
- Факты о проекте (статусы, договорённости, кто что делает) правилами не являются: пропусти их.
- Не повторяй то, что уже записано, даже другими словами.
- Не возвращай то, что владелец отменил, ни в какой формулировке. У отмены указана причина: учти её в остальных правилах.
- Одно правило — одна мысль, одно-два предложения, в повелительном наклонении, по-русски.

Область правила:
- "all": касается агента любой роли.
- "role": касается работы только одной роли. Тогда укажи её имя из списка ролей.

Ответ: только JSON-массив, без текста вокруг. Элемент: {"scope": "all" | "role", "role": "<имя роли или null>", "text": "<правило>", "basis": [<номера замечаний, на которые оно опирается>]}. Если обобщать нечего, верни [].`;

/** The learner for one isolated project: its rules stay in it, so they may be about this project and its owner's ways. */
const ISOLATED_PROMPT = `Ты разбираешь обратную связь владельца одной команде агентов и вытаскиваешь из неё правила для этой команды. Правила попадут в её память на будущее, поэтому ошибка здесь дорогая: лучше пропустить, чем записать лишнее.

Как отбирать:
- Правило берётся только из слов и действий владельца. Ничего не домысливай и не добавляй от себя.
- Правило должно быть верным и дальше, а не только в одной ситуации. Разовое указание («сделай это сейчас», «напиши ему про то») правилом не является: пропусти его.
- Не повторяй то, что уже записано, даже другими словами.
- Не возвращай то, что владелец отменил, ни в какой формулировке. У отмены указана причина: учти её в остальных правилах.
- Одно правило — одна мысль, одно-два предложения, в повелительном наклонении, по-русски.

Ответ: только JSON-массив, без текста вокруг. Элемент: {"text": "<правило>", "basis": [<номера замечаний, на которые оно опирается>]}. Если обобщать нечего, верни [].`;

interface Feedback { eventId: number; projectId: string | null; text: string }
interface Proposal { scope?: unknown; role?: unknown; text?: unknown; basis?: unknown }

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const cut = (s: string | null | undefined, n: number) => { const t = (s ?? '').trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };

export class KnowledgeBase {
  /** One answer of a model to a system text and a prompt. Set by the runtime; without it nothing is learnt. */
  think: ((system: string, prompt: string) => Promise<string>) | null = null;
  private learning = false; private timer: NodeJS.Timeout | null = null;
  constructor(private team: Team) {}

  list(): Knowledge[] { return this.team.db.all<Knowledge>('knowledge', '1=1 ORDER BY created_at DESC, id DESC'); }
  get(id: string): Knowledge { const k = this.team.db.get<Knowledge>('knowledge', id); if (!k) throw new TeamError(`знание ${id} не найдено`, 404); return k; }
  /** The learnt rules an agent reads: `all` for everyone, `role` for its role, `project` for its project (learnt there while it was isolated). */
  rules(scope: 'all' | 'role' | 'project', id?: string): string {
    const rows = scope === 'all' ? this.team.db.all<Knowledge>('knowledge', "scope = 'all' AND status = 'active' ORDER BY created_at, id")
      : this.team.db.all<Knowledge>('knowledge', `scope = ? AND ${scope === 'role' ? 'role_id' : 'project_id'} = ? AND status = 'active' ORDER BY created_at, id`, scope, id ?? '');
    return rows.map((k) => `- ${k.text}`).join('\n');
  }
  status() { return { lastRunAt: this.team.db.setting('learn.last_run'), lastResult: this.team.db.setting('learn.last_result'), canLearn: !!this.think }; }

  // ------------------------------------------------------------------ what the owner said and did
  /** The owner's feedback after the given event, each piece with what it was about. */
  feedback(sinceEventId: number): Feedback[] {
    const { team } = this; const out: Feedback[] = [];
    const rows = team.db.all<{ id: number; projectId: string | null; type: string; decisionId: string | null; payload: Record<string, unknown> }>('events',
      "id > ? AND actor_kind = 'owner' AND type IN ('gateway.rejected','gateway.approved','intervention.note','intervention.override','decision.classified') ORDER BY id", sinceEventId);
    const roleOf = (agentId: string | null | undefined) => { const a = agentId ? team.db.get<{ roleId: string }>('agents', agentId) : null; return a ? team.role(a.roleId).name : null; };
    const where = (projectId: string | null, agentId?: string | null) => { const p = projectId ? team.db.get<{ name: string }>('projects', projectId) : null; const r = roleOf(agentId); return `проект «${p?.name ?? '—'}»${r ? `, роль агента: ${r}` : ''}`; };
    for (const e of rows) {
      const p = e.payload ?? {};
      if (e.type === 'gateway.rejected' || e.type === 'gateway.approved') {
        const m = team.db.get<Message>('messages', String(p.messageId ?? '')); if (!m || m.kind === 'read') continue;
        const what = m.kind === 'outside_call' ? 'вызов коннектора' : m.action ? `запись в трекере` : 'сообщение человеку';
        if (e.type === 'gateway.rejected') out.push({ eventId: e.id, projectId: e.projectId, text: `${where(e.projectId, m.agentId)}. Владелец отклонил ${what}. Причина: ${cut(m.rejectReason, 700)}\nТекст агента был: ${cut(m.draftText, 700)}` });
        else if (p.edited && m.finalText) out.push({ eventId: e.id, projectId: e.projectId, text: `${where(e.projectId, m.agentId)}. Владелец поправил ${what} перед отправкой.\nБыло: ${cut(m.draftText, 600)}\nСтало: ${cut(m.finalText, 600)}` });
      } else if (e.type === 'intervention.note') {
        if (typeof p.text === 'string' && p.text.trim()) out.push({ eventId: e.id, projectId: e.projectId, text: `${where(e.projectId, String(p.agentId ?? ''))}. Владелец написал агенту: ${cut(p.text, 900)}` });
      } else if (e.decisionId) {
        const d = team.db.get<Decision>('decisions', e.decisionId); if (!d) continue;
        const head = `${where(e.projectId, d.agentId)}. Решение агента «${cut(d.title, 160)}» (класс ${d.klass}, агент рекомендовал ${d.recommendation})`;
        if (e.type === 'intervention.override') { if (p.previous && p.previous !== p.chosen || p.comment) out.push({ eventId: e.id, projectId: e.projectId, text: `${head}. Владелец выбрал ${String(p.chosen)}${p.previous ? ` вместо ${String(p.previous)}` : ''}${p.comment ? `. Комментарий: ${cut(String(p.comment), 500)}` : ''}` }); }
        else {
          const r = (p.reinforcement ?? {}) as { pivotalMatch?: boolean; deciderMatch?: boolean; classMatch?: boolean };
          const missed = [r.pivotalMatch === false ? 'разворотное оно или рядовое' : '', r.deciderMatch === false ? 'кто должен решать' : '', r.classMatch === false ? 'класс решения' : ''].filter(Boolean);
          if (missed.length || p.note) out.push({ eventId: e.id, projectId: e.projectId, text: `${head}. Владелец оценил его иначе, чем агент${missed.length ? `: ${missed.join(', ')}` : ''}${p.note ? `. Заметка владельца: ${cut(String(p.note), 500)}` : ''}` });
        }
      }
    }
    return out;
  }

  // ------------------------------------------------------------------ learning
  /**
   * Reads the feedback given since the last pass and writes down what holds for every project. The feedback of an
   * isolated project is read in a pass of its own, and what is learnt from it is a rule of that project only: it is
   * never mixed with the rest, so nothing said there reaches the other teams.
   */
  async learn(): Promise<{ read: number; added: Knowledge[] }> {
    const { team } = this;
    if (!this.think) throw new TeamError('обучение недоступно: нет модели для разбора');
    if (this.learning) return { read: 0, added: [] };
    this.learning = true;
    try {
      const cursor = Number(team.db.setting('learn.cursor') ?? 0);
      const last = team.db.query<{ id: number | null }>('SELECT MAX(id) id FROM events')[0]?.id ?? cursor;
      const items = this.feedback(cursor);
      const done = (result: string) => { team.db.setSetting('learn.cursor', String(last)); team.db.setSetting('learn.last_run', now()); team.db.setSetting('learn.last_result', result); };
      if (!items.length) { done('новой обратной связи не было'); return { read: 0, added: [] }; }
      const isolated = new Set(team.db.query<{ id: string }>('SELECT id FROM projects WHERE isolated = 1').map((p) => p.id));
      const groups = new Map<string | null, Feedback[]>();
      for (const f of items) { const key = f.projectId && isolated.has(f.projectId) ? f.projectId : null; groups.set(key, [...(groups.get(key) ?? []), f]); }
      const added: Knowledge[] = [];
      // a failed call leaves the cursor where it was: the same feedback is read again next time
      for (const [projectId, group] of groups) added.push(...await this.pass(group, projectId));
      done(`прочитано замечаний: ${items.length}, записано правил: ${added.length}`);
      return { read: items.length, added };
    } finally { this.learning = false; }
  }

  /** One pass of the learner over some feedback: for every project when `isolatedProject` is null, else for that project alone. */
  private async pass(items: Feedback[], isolatedProject: string | null): Promise<Knowledge[]> {
    const { team } = this;
    const roles = team.db.all<Role>('roles');
    const all = this.list().filter((k) => isolatedProject ? k.scope === 'project' && k.projectId === isolatedProject : k.scope !== 'project');
    const prompt = [
      isolatedProject ? '' : `Роли (имя — название): ${roles.map((r) => `${r.name} — ${r.title}`).join('; ')}`,
      `Уже записано:\n${all.filter((k) => k.status === 'active').map((k) => isolatedProject ? `- ${k.text}` : `- [${k.scope === 'all' ? 'all' : roles.find((r) => r.id === k.roleId)?.name}] ${k.text}`).join('\n') || '(ничего)'}`,
      `Правила владельца, записанные им самим:\n${[team.globalMemory(), ...team.gateway.lessons().filter((l) => l.active && l.scope !== 'persona').map((l) => `- ${l.text}`)].filter(Boolean).join('\n') || '(ничего)'}`,
      `Отменено владельцем:\n${all.filter((k) => k.status === 'reverted').map((k) => `- ${k.text} — причина: ${REVERT_REASONS[k.revertReason ?? ''] ?? k.revertReason ?? 'не указана'}`).join('\n') || '(ничего)'}`,
      `Новая обратная связь владельца:\n${items.map((f, i) => `[${i + 1}] ${f.text}`).join('\n\n')}`,
    ].filter(Boolean).join('\n\n');
    const reply = await this.think!(isolatedProject ? ISOLATED_PROMPT : SYSTEM_PROMPT, prompt);
    const raw = /\[[\s\S]*\]/.exec(reply)?.[0];
    let proposals: Proposal[] = [];
    try { proposals = raw ? JSON.parse(raw) as Proposal[] : []; } catch { /* not a list: nothing learnt from this pass */ }
    if (!Array.isArray(proposals)) proposals = [];
    const known = new Set(this.list().filter((k) => isolatedProject ? k.scope === 'project' && k.projectId === isolatedProject : k.scope !== 'project').map((k) => norm(k.text)));
    const added: Knowledge[] = [];
    for (const p of proposals) {
      const text = typeof p.text === 'string' ? p.text.trim() : '';
      const role = !isolatedProject && p.scope === 'role' ? roles.find((r) => r.name === p.role) : null;
      if (text.length < 10 || text.length > 500 || known.has(norm(text)) || (!isolatedProject && p.scope !== 'all' && !role)) continue;
      const basis = (Array.isArray(p.basis) ? p.basis : []).map((n) => items[Number(n) - 1]).filter((f): f is Feedback => !!f);
      const projects = [...new Set(basis.map((f) => f.projectId).filter(Boolean))];
      const k: Knowledge = { id: newId('k'), scope: isolatedProject ? 'project' : role ? 'role' : 'all', roleId: role?.id ?? null, text, basis: basis.map((f) => f.text).join('\n\n'), projectId: isolatedProject ?? (projects.length === 1 ? projects[0]! : null), source: 'learned', status: 'active', revertReason: null, createdAt: now(), revertedAt: null };
      team.db.insert('knowledge', k); known.add(norm(text)); added.push(k);
      team.emit({ type: 'knowledge.learned', projectId: k.projectId, actor: SYSTEM, summary: `Выучено (${isolatedProject ? 'для этого проекта' : role ? `роль ${role.title}` : 'для всех'}): ${text.slice(0, 160)}`, payload: { knowledgeId: k.id } });
    }
    return added;
  }

  revert(id: string, reason: string): Knowledge {
    const k = this.get(id);
    if (!REVERT_REASONS[reason]) throw new TeamError(`причина должна быть одной из: ${Object.keys(REVERT_REASONS).join(', ')}`);
    this.team.db.update('knowledge', k.id, { status: 'reverted', revertReason: reason, revertedAt: now() });
    this.team.emit({ type: 'knowledge.reverted', projectId: k.projectId, actor: OWNER, summary: `Владелец отменил выученное: ${k.text.slice(0, 120)} (${REVERT_REASONS[reason]})`, payload: { knowledgeId: k.id, reason } });
    return this.get(id);
  }
  /** The owner rewrites a rule in his own words. It keeps its place and scope; agents read the new text from their next turn, and the learner sees it among what is already written. */
  edit(id: string, text: string): Knowledge {
    const k = this.get(id); const t = text.trim();
    if (t.length < 10 || t.length > 500) throw new TeamError('текст правила должен быть от 10 до 500 знаков');
    if (t === k.text) return k;
    this.team.db.update('knowledge', k.id, { text: t });
    this.team.emit({ type: 'knowledge.edited', projectId: k.projectId, actor: OWNER, summary: `Владелец поправил выученное: ${t.slice(0, 120)}`, payload: { knowledgeId: k.id, from: k.text, to: t } });
    return this.get(id);
  }
  restore(id: string): Knowledge {
    const k = this.get(id);
    this.team.db.update('knowledge', k.id, { status: 'active', revertReason: null, revertedAt: null });
    this.team.emit({ type: 'knowledge.restored', projectId: k.projectId, actor: OWNER, summary: `Владелец вернул выученное: ${k.text.slice(0, 120)}`, payload: { knowledgeId: k.id } });
    return this.get(id);
  }

  /** Learns when the time since the last pass is up. Counted from that pass, not from the start of the service: a restart does not put it off. */
  start(everyMs = 3_600_000, checkMs = 60_000) {
    this.stop();
    const due = () => { const last = this.team.db.setting('learn.last_run'); return !last || Date.now() - new Date(last).getTime() >= everyMs; };
    const pass = () => { if (!this.think || this.learning || !due()) return; void this.learn().catch((e) => { this.team.db.setSetting('learn.last_run', now()); this.team.db.setSetting('learn.last_result', `ошибка: ${e instanceof Error ? e.message : String(e)}`); console.warn(`[aya] learning: ${e instanceof Error ? e.message : String(e)}`); }); };
    this.timer = setInterval(pass, Math.min(checkMs, everyMs));
    this.timer.unref();
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  // ------------------------------------------------------------------ carrying the setup to another machine
  /**
   * Everything the owner taught that is not tied to a project: no projects, agents, tasks or tokens, and of the people
   * only the names that style lessons are about.
   * What a rule was learnt from stays behind too: it quotes the project's own messages.
   */
  exportSetup(): Setup {
    const { team } = this; const roles = team.db.all<Role>('roles'); const name = (id: string | null) => roles.find((r) => r.id === id)?.name ?? null;
    return {
      format: 'aya-setup', version: 1, exportedAt: now(), globalMemory: team.globalMemory(),
      roles: roles.map((r) => ({ name: r.name, memory: r.memory, prompt: r.prompt.endsWith('.md') ? null : r.prompt })),
      knowledge: this.list().reverse().filter((k) => k.scope !== 'project').map((k) => ({ scope: k.scope as 'all' | 'role', role: name(k.roleId), text: k.text, status: k.status, revertReason: k.revertReason, createdAt: k.createdAt })),
      // a lesson about one person travels with the person's name and finds them by it on the other machine
      lessons: team.gateway.lessons().map((l) => ({ scope: l.scope, role: l.scope === 'role' ? name(l.scopeId) : null, persona: l.scope === 'persona' ? team.personas().find((x) => x.id === l.scopeId)?.name ?? null : null, text: l.text, source: l.source, before: l.before, after: l.after, active: l.active })),
      autonomy: team.db.query<{ roleId: string; klass: string; level: number }>('SELECT role_id roleId, klass, level FROM autonomy').map((a) => ({ role: name(a.roleId), klass: a.klass, level: a.level })).filter((a) => a.role),
    };
  }

  /** Adds what the file has and this machine lacks; what is already here stays. A role's own text and the autonomy steps are taken from the file. */
  importSetup(s: Setup): Record<string, number> {
    const { team } = this;
    if (s?.format !== 'aya-setup' || s.version !== 1) throw new TeamError('это не файл настроек aya (format: aya-setup, version: 1)');
    const roles = team.db.all<Role>('roles'); const byName = (n: string | null | undefined) => roles.find((r) => r.name === n);
    const merge = (cur: string, add: string) => { const have = new Set(cur.split('\n').map(norm)); const fresh = (add ?? '').split('\n').filter((l) => l.trim() && !have.has(norm(l))); return fresh.length ? [cur.trim(), ...fresh].filter(Boolean).join('\n') : null; };
    const n = { globalMemory: 0, roleMemory: 0, rolePrompts: 0, knowledge: 0, lessons: 0, lessonsWithoutPerson: 0, autonomy: 0 };
    const g = merge(team.globalMemory(), s.globalMemory ?? ''); if (g !== null) { team.db.setSetting('memory', g); n.globalMemory = 1; }
    for (const r of s.roles ?? []) {
      const role = byName(r.name); if (!role) continue;
      const m = merge(role.memory, r.memory ?? ''); if (m !== null) { team.db.update('roles', role.id, { memory: m }); n.roleMemory++; }
      if (r.prompt && !r.prompt.endsWith('.md') && r.prompt !== role.prompt && builtinPrompt(role.name)) { team.db.update('roles', role.id, { prompt: r.prompt }); n.rolePrompts++; }
    }
    const known = new Set(this.list().map((k) => norm(k.text)));
    for (const k of s.knowledge ?? []) {
      const role = k.scope === 'role' ? byName(k.role) : null;
      if (!k.text?.trim() || known.has(norm(k.text)) || (k.scope === 'role' && !role)) continue;
      const reverted = k.status === 'reverted';
      team.db.insert('knowledge', { id: newId('k'), scope: role ? 'role' : 'all', roleId: role?.id ?? null, text: k.text.trim(), basis: '', projectId: null, source: 'import', status: reverted ? 'reverted' : 'active', revertReason: reverted ? k.revertReason ?? null : null, createdAt: k.createdAt ?? now(), revertedAt: reverted ? now() : null } satisfies Knowledge);
      known.add(norm(k.text)); n.knowledge++;
    }
    const lessons = new Set(team.gateway.lessons().map((l) => `${l.scope}:${l.scopeId ?? ''}:${norm(l.text)}`));
    for (const l of s.lessons ?? []) {
      const role = l.scope === 'role' ? byName(l.role) : null;
      const persona = l.scope === 'persona' ? team.personas().find((x) => x.name === l.persona) : null;
      if (!l.text?.trim() || !['all', 'role', 'persona'].includes(l.scope)) continue;
      // the person is not on this machine yet: the lesson has no one to apply to
      if ((l.scope === 'role' && !role) || (l.scope === 'persona' && !persona)) { if (l.scope === 'persona') n.lessonsWithoutPerson++; continue; }
      const scopeId = role?.id ?? persona?.id ?? null;
      const key = `${l.scope}:${scopeId ?? ''}:${norm(l.text)}`; if (lessons.has(key)) continue;
      team.db.insert('style_lessons', { id: newId('l'), scope: l.scope, scopeId, text: l.text.trim(), source: l.source ?? 'rule', before: l.before ?? null, after: l.after ?? null, active: l.active !== false, createdAt: now() } satisfies StyleLesson);
      lessons.add(key); n.lessons++;
    }
    for (const a of s.autonomy ?? []) { const role = byName(a.role); if (role && [1, 2, 3].includes(a.level)) { team.db.run('INSERT INTO autonomy (role_id, klass, level) VALUES (?,?,?) ON CONFLICT(role_id, klass) DO UPDATE SET level = excluded.level', role.id, a.klass, a.level); n.autonomy++; } }
    team.emit({ type: 'setup.imported', actor: OWNER, summary: `Настройки перенесены из файла: ${Object.entries(n).filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join(', ') || 'нового не было'}`, payload: n });
    return n;
  }
}

export interface Setup {
  format: 'aya-setup'; version: 1; exportedAt: string; globalMemory: string;
  roles: { name: string; memory: string; prompt: string | null }[];
  knowledge: { scope: 'all' | 'role'; role: string | null; text: string; status: 'active' | 'reverted'; revertReason: string | null; createdAt: string }[];
  lessons: { scope: StyleLesson['scope']; role: string | null; persona?: string | null; text: string; source: StyleLesson['source']; before: string | null; after: string | null; active: boolean }[];
  autonomy: { role: string | null; klass: string; level: number }[];
}
