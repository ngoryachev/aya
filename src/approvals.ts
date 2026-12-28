import { OWNER, TeamError, type Team } from './team.js';
import type { Decider, Message, TeamEvent } from './types.js';
import { consoleLink } from './login-pass.js';
import { attachmentLabel } from './gateway.js';
import type { DecideCtx } from './guard/decide.js';
import type { CardAction } from './guard/cards.js';
import { grantKindsFor } from './guard/grants.js';
import { addDays, localDay, MAX_BUTTON_ITEMS } from './pauses.js';

/**
 * How the guard asks the owner about an action at level 1 (the single decision point's `ask_owner`). Today: a gateway
 * message with the approval card and the Telegram buttons; part 4 replaces it with its own card. `guardRowId`: the id
 * of the log row the ask is written under.
 */
export interface OwnerAsk { ask(ctx: DecideCtx, req: { why: string; guardRowId: string }): Promise<{ requestId: string }> }

/** Today's owner ask: an `outside_call` becomes a gateway message waiting for approval; on approval the hand runs it. */
export function approvalsAsk(team: Team): OwnerAsk {
  return {
    async ask(ctx, req) {
      if (ctx.call.kind !== 'outside_call') throw new TeamError(`одобрение владельца для «${ctx.call.kind}» идёт своим путём, не через вызов коннектора`);
      const params = (ctx.call.params && typeof ctx.call.params === 'object' ? ctx.call.params : {}) as Record<string, unknown>;
      const m = await team.gateway.submitOutsideCall({ agentId: ctx.agentId, taskId: ctx.taskId, server: ctx.call.server, tool: ctx.call.tool, params, klass: ctx.klass, hash: ctx.hash, guardRowId: req.guardRowId, why: req.why });
      return { requestId: m.id };
    },
  };
}

/** A button under a chat message: what it says and what pressing it sends back. */
export interface Button { text: string; data: string }
/** A chat message the owner can act on right there: the text and its buttons. */
export interface Card { text: string; buttons: Button[][] }

/** What a press asks for; it fits Telegram's 64 bytes of button data. */
const DATA = /^(m|c)([+-]):([a-z]+_[a-z0-9]+)(?::([a-z]+_[a-z0-9]+))?$/;
/** A press on a decision to classify: as the agent proposed (=), the owner decides (o), the agent decides itself (s). */
const CLASSIFY = /^d([=os]):(d_[a-z0-9]+)$/;
/** A press on an option of a decision the owner makes (dc), or of one still to classify: the owner takes it and picks (dk). */
const CHOOSE = /^d([ck]):(d_[a-z0-9]+):([A-Za-z0-9_-]{1,12})$/;
/** A press on a guard card: once (o), for this task (t), reject (r), allow always asked (a) and confirmed (A), explain (e). */
const GUARD = /^g([otraAe]):(gk_[a-z0-9]+)$/;
/**
 * A press on a pause of the review message: lift it (pl), or extend its review by N days from today (px). The day of
 * the message (YYYYMMDD) comes with it: the buttons left after the press are those of that message, numbered as in it.
 */
const PAUSE_LIFT = /^pl:(ps_[a-z0-9]+):(\d{8})$/;
const PAUSE_EXTEND = /^px:(ps_[a-z0-9]+):(\d{1,3}):(\d{8})$/;
/** What of an option's label fits a button. */
const LABEL = 48;
/** What of a draft fits a card: a Telegram message is at most 4096 characters. */
const DRAFT = 3000;

const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n)}…\n[дальше в консоли: показано ${n} из ${t.length} знаков]` : t);

/** Where a message goes, as the owner reads it. */
function whereTo(team: Team, m: Message): string {
  const who = m.personaId ? team.persona(m.personaId).name : null;
  const a = m.action;
  if (a?.type === 'outside_call') return `коннектор ${a.server}, инструмент ${a.tool} (${a.klass})`;
  if (a?.type === 'tracker_update') return `трекер ${a.key}`;
  if (a?.type === 'tracker_create') return `трекер ${a.project}, новая задача`;
  if (a?.type === 'review_mark' || a?.type === 'review_request') return 'канал ревью';
  if (a?.type === 'thread_reply') return `${who ?? 'тред'} (ответ в треде канала)`;
  if (a?.type === 'reaction') return `реакция в Slack на сообщение (канал ${a.conversation})`;
  if (a?.type === 'channel_post') return `${who ?? 'канал'} (в канале, с упоминанием)`;
  return who ? `${who}${m.channel ? ` (${m.channel})` : ''}` : m.channel;
}

/**
 * The card of what waits for the owner in the gateway, for a chat whose bot reads his presses: a message to let out,
 * with its whole text, or a contact to allow. Anything else is not a card.
 */
export function approvalCard(team: Team, e: TeamEvent, publicUrl: string): Card | null {
  const p = (e.payload ?? {}) as Record<string, unknown>;
  const project = e.projectId ? team.db.get<{ name: string }>('projects', e.projectId)?.name : null;
  const head = `aya${project ? ` · ${project}` : ''}`;
  if (e.type === 'gateway.approval_needed' && typeof p.messageId === 'string') {
    const m = team.gateway.message(p.messageId);
    if (m.status !== 'pending_approval') return null;
    const who = m.agentId ? team.agent(m.agentId).alias : 'команда';
    const title = m.kind === 'read' ? `Запрос на чтение Slack ждёт одобрения: ${who}` : m.kind === 'outside_call' ? `Вызов коннектора ждёт одобрения: ${who} → ${whereTo(team, m)}` : `Сообщение ждёт одобрения: ${who} → ${whereTo(team, m)}`;
    return {
      text: `${head}\n${title}\n\n${clip(m.draftText.trim(), DRAFT)}${m.replyToExternal ? `\n\n↩ ответом на сообщение ${m.replyToExternal}` : ''}${m.attachment ? `\n\n📎 С этим текстом уйдёт файл: ${attachmentLabel(m.attachment)}\n${m.attachment.path}` : ''}\n\nОтветь на это сообщение текстом, чтобы отклонить его с этой причиной. Поправить текст можно в консоли: ${consoleLink(team, publicUrl, 'messages', m.projectId)}`,
      buttons: [[{ text: '✅ Одобрить', data: `m+:${m.id}` }, { text: '❌ Отклонить', data: `m-:${m.id}` }]],
    };
  }
  if (e.type === 'gateway.contact_requested' && typeof p.agentId === 'string' && typeof p.personaId === 'string') {
    const agent = team.agent(p.agentId); const persona = team.persona(p.personaId);
    const first = team.db.one<Message>('messages', "agent_id = ? AND persona_id = ? AND status = 'pending_contact' ORDER BY created_at", agent.id, persona.id);
    const about = [persona.title, persona.expertise].filter(Boolean).join(', ');
    return {
      text: `${head}\n${agent.alias} просит разрешить контакт с ${persona.name}${about ? ` (${about})` : ''}, ${persona.channel}.${first ? `\n\nПервое сообщение (после разрешения придёт на одобрение отдельно):\n${clip(first.draftText.trim(), 1500)}` : ''}`,
      buttons: [[{ text: '✅ Разрешить', data: `c+:${agent.id}:${persona.id}` }, { text: '🚫 Запретить', data: `c-:${agent.id}:${persona.id}` }]],
    };
  }
  return null;
}

/**
 * The card of a decision that waits for the owner's classification: what it is about, its options and what the agent
 * proposes, with buttons for the usual answers. The console stays for anything else (another decider, a note).
 */
export function classifyCard(team: Team, decisionId: string, publicUrl: string): Card | null {
  const d = team.decisions.get(decisionId);
  if (d.status !== 'candidate') return null;
  const agent = team.agent(d.agentId);
  const project = team.db.get<{ name: string }>('projects', d.projectId)?.name;
  const proposedName = team.decisions.deciderName(d.proposedDecider, d);
  const proposed = `${d.proposedPivotal ? 'разворотное' : 'рядовое'}, решает ${d.proposedDecider.kind === 'owner' ? 'ты' : proposedName}`;
  const options = d.options.map((o) => `${o.key} — ${o.label}${o.consequences ? `\n   ${clip(o.consequences, 300)}` : ''}`).join('\n');
  const short = (t: string) => (t.length > LABEL ? `${t.slice(0, LABEL - 1)}…` : t);
  // picking an option is deciding it yourself; the other buttons hand the decision to someone else
  const rows: Button[][] = d.options.map((o) => [{ text: short(`${o.key === d.recommendation ? '⭐ ' : ''}${o.key}: ${o.label}`), data: `dk:${d.id}:${o.key}` }]);
  const handOver: Button[] = [];
  if (d.proposedDecider.kind === 'agent' || d.proposedDecider.kind === 'persona') handOver.push({ text: short(`✅ Пусть решит ${proposedName}`), data: `d=:${d.id}` });
  handOver.push({ text: short(`🤖 Пусть решит ${agent.alias}${d.proposedDecider.kind === 'self' ? ' (предлагает)' : ''}`), data: `ds:${d.id}` });
  rows.push(handOver);
  return {
    text: `aya${project ? ` · ${project}` : ''}\nРешение ждёт классификации: «${d.title}» (${agent.alias})${d.context.trim() ? `\n\n${clip(d.context.trim(), 1200)}` : ''}\n\nВарианты:\n${options}\n\nРекомендация ${agent.alias}: ${d.recommendation}. ${agent.alias} предлагает: ${proposed}.\n\nНажми вариант, чтобы решить самому, или отдай решение кнопкой внизу. Другого решающего или заметку можно задать в консоли: ${consoleLink(team, publicUrl, 'decisions', d.projectId)}`,
    buttons: rows,
  };
}

/** The card of a decision the owner makes: what it is about and its options, one button for each. */
export function chooseCard(team: Team, decisionId: string, publicUrl: string): Card | null {
  const d = team.decisions.get(decisionId);
  if (d.status !== 'awaiting' || d.decider?.kind !== 'owner' || d.postponedAt) return null;
  const agent = team.agent(d.agentId);
  const project = team.db.get<{ name: string }>('projects', d.projectId)?.name;
  const options = d.options.map((o) => `${o.key} — ${o.label}${o.consequences ? `\n   ${clip(o.consequences, 400)}` : ''}`).join('\n');
  const short = (t: string) => (t.length > LABEL ? `${t.slice(0, LABEL - 1)}…` : t);
  return {
    text: `aya${project ? ` · ${project}` : ''}\nРешение ждёт твоего выбора: «${d.title}» (${agent.alias})${d.context.trim() ? `\n\n${clip(d.context.trim(), 1200)}` : ''}\n\nВарианты:\n${options}\n\nРекомендация ${agent.alias}: ${d.recommendation}.${d.rationale.trim() ? ` ${clip(d.rationale.trim(), 600)}` : ''}\n\nВыбрать с комментарием, отложить или отменить можно в консоли: ${consoleLink(team, publicUrl, 'decisions', d.projectId)}`,
    buttons: d.options.map((o) => [{ text: short(`${o.key === d.recommendation ? '⭐ ' : ''}${o.key}: ${o.label}`), data: `dc:${d.id}:${o.key}` }]),
  };
}

async function choosePress(team: Team, id: string, key: string): Promise<Outcome> {
  const d = team.decisions.get(id);
  // what is already decided is changed only in the console, on purpose, not by a stray press on an old card
  if (d.status !== 'awaiting' || d.decider?.kind !== 'owner') return { note: 'Уже не ждёт твоего выбора', line: `Уже не ждёт: решение ${d.status === 'resolved' ? `принято (${d.chosen})` : d.status === 'cancelled' ? 'отменено' : 'у другого решающего'}` };
  team.decisions.override(id, key);
  const o = d.options.find((x) => x.key === key)!;
  return { note: `Выбрано: ${key}`, line: `✅ Выбрано: ${key} — ${o.label}` };
}

async function classifyPress(team: Team, how: '=' | 'o' | 's', id: string, chosen?: string): Promise<Outcome> {
  const d = team.decisions.get(id);
  if (d.status !== 'candidate') return { note: 'Уже классифицировано', line: 'Уже не ждёт: решение уже классифицировано' };
  const decider: Decider = how === '=' ? d.proposedDecider : how === 'o' ? { kind: 'owner' } : { kind: 'self' };
  if (chosen) {
    const o = d.options.find((x) => x.key === chosen);
    if (!o) return { note: `Нет варианта ${chosen}`, line: null };
    team.decisions.classify(id, { pivotal: d.proposedPivotal, decider, chosen });
    return { note: `Выбрано: ${chosen}`, line: `✅ Решаешь ты, выбрано: ${chosen} — ${o.label}` };
  }
  const after = team.decisions.classify(id, { pivotal: d.proposedPivotal, decider });
  const who = team.decisions.deciderName(decider, d);
  return { note: `Решает ${who}`, line: `✅ Классифицировано: решает ${who}${after.status === 'resolved' ? `, принято: ${after.chosen}` : ''}` };
}

/**
 * What a press did: a short note for the owner and a line that settles the card, or null when the card stays open.
 * `card`: a message to send instead of the note (a confirmation to press, the model's opinion).
 */
export interface Outcome { note: string; line: string | null; card?: Card; buttons?: Button[][] }

/**
 * The buttons of a review message of pauses: a row per item of that message (its `pauseIds`, in its order) still
 * active and due, numbered as in the message. At most MAX_BUTTON_ITEMS items; the rest are answered in the console.
 */
export function pauseButtons(team: Team, pauseIds: string[], day: string, today = localDay()): Button[][] {
  const d = day.replace(/-/g, '');
  return pauseIds.slice(0, MAX_BUTTON_ITEMS).flatMap((id, i) => {
    const p = team.db.get<{ status: string; reviewOn: string }>('pauses', id);
    if (!p || p.status !== 'active' || p.reviewOn > today) return [];
    const n = i + 1;
    return [[{ text: `▶ Снять №${n}`, data: `pl:${id}:${d}` }, { text: `+7 дн. №${n}`, data: `px:${id}:7:${d}` }, { text: `+30 дн. №${n}`, data: `px:${id}:30:${d}` }]];
  });
}

/** The pauses a project's review message of a day listed, in its order; null when that message is not found. */
function reviewListed(team: Team, projectId: string, day: string): string[] | null {
  const w = "type = 'pause.review_due' AND project_id = ? AND json_extract(payload, '$.day') = ?";
  const r = team.db.query<{ payload: string }>(`SELECT payload FROM (SELECT id, payload FROM main.events WHERE ${w} UNION ALL SELECT id, payload FROM archive.events WHERE ${w}) ORDER BY id DESC LIMIT 1`, projectId, day, projectId, day)[0];
  if (!r) return null;
  try { const ids = (JSON.parse(r.payload) as { pauseIds?: unknown }).pauseIds; return Array.isArray(ids) ? ids.map(String) : null; } catch { return null; }
}

async function pausePress(team: Team, id: string, days: number | null, cardDay: string): Promise<Outcome> {
  const p = team.pauses.get(id);
  const what = p.taskId ? `«${team.db.get<{ title: string }>('tasks', p.taskId)?.title ?? p.taskId}»` : `тикет ${p.trackerKey}`;
  const today = localDay();
  const day = `${cardDay.slice(0, 4)}-${cardDay.slice(4, 6)}-${cardDay.slice(6, 8)}`;
  // the buttons left are those of the message pressed, never another day's list
  const left = () => { const ids = reviewListed(team, p.projectId, day); return ids ? pauseButtons(team, ids, day, today) : undefined; };
  if (days === null) {
    team.pauses.lift(p.id, OWNER);
    team.tellPm(p.projectId, 'owner_change', { what: `${p.taskId ? `задачу ${p.taskId}` : `тикет ${p.trackerKey}`}: пауза снята` }, `pause:${p.id}`);
    return { note: 'Пауза снята', line: `▶ Пауза снята: ${what}`, buttons: left() };
  }
  if (days < 1 || days > 365) return { note: 'Не понял кнопку', line: null };
  const after = team.pauses.extend(p.id, addDays(today, days), OWNER);
  return { note: `Пересмотр ${after.reviewOn}`, line: `⏩ ${what}: пауза продлена, пересмотр ${after.reviewOn}`, buttons: left() };
}

/** Carries out a press on a card, or a rejection the owner wrote in reply to one. Never throws. */
export async function act(team: Team, data: string, reason?: string): Promise<Outcome> {
  const pl = PAUSE_LIFT.exec(data); const px = PAUSE_EXTEND.exec(data);
  if (pl || px) {
    try { return pl ? await pausePress(team, pl[1]!, null, pl[2]!) : await pausePress(team, px![1]!, Number(px![2]), px![3]!); } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (e instanceof TeamError && (e.status === 409 || e.status === 404)) return { note: msg, line: `Уже не ждёт: ${msg}` };
      return { note: `Не вышло: ${msg}`.slice(0, 190), line: null };
    }
  }
  const g = GUARD.exec(data);
  if (g) {
    try { return await guardPress(team, g[1] as GuardKey, g[2]!, reason); } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (e instanceof TeamError && (e.status === 409 || e.status === 404)) return { note: msg, line: `Уже не ждёт: ${msg}` };
      return { note: `Не вышло: ${msg}`.slice(0, 190), line: null };
    }
  }
  const k = CLASSIFY.exec(data); const ch = CHOOSE.exec(data);
  if (k || ch) {
    try { return k ? await classifyPress(team, k[1] as '=' | 'o' | 's', k[2]!) : ch![1] === 'k' ? await classifyPress(team, 'o', ch![2]!, ch![3]!) : await choosePress(team, ch![2]!, ch![3]!); } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (e instanceof TeamError && (e.status === 409 || e.status === 404)) return { note: msg, line: `Уже не ждёт: ${msg}` };
      return { note: `Не вышло: ${msg}`.slice(0, 190), line: null };
    }
  }
  const d = DATA.exec(data);
  if (!d) return { note: 'Не понял кнопку', line: null };
  const [, what, sign, id, persona] = d as unknown as [string, 'm' | 'c', '+' | '-', string, string | undefined];
  try {
    if (what === 'm') {
      if (sign === '+') {
        const m = await team.gateway.approve(id);
        return m.status === 'sent' ? { note: 'Отправлено', line: '✅ Одобрено и отправлено' } : { note: `Статус: ${m.status}`, line: `✅ Одобрено, статус сообщения: ${m.status}` };
      }
      const status = team.gateway.message(id).status;
      if (status !== 'pending_approval' && status !== 'pending_contact') return { note: `Уже не ждёт: ${status}`, line: `Уже не ждёт: сообщение в статусе ${status}` };
      const why = reason?.trim() || 'Владелец отклонил в Telegram без комментария.';
      team.gateway.reject(id, why);
      return { note: 'Отклонено', line: `❌ Отклонено${reason?.trim() ? `: ${why}` : ''}` };
    }
    if (!persona) return { note: 'Не понял кнопку', line: null };
    team.gateway.setContact(id, persona, sign === '+' ? 'approved' : 'denied');
    return sign === '+' ? { note: 'Контакт разрешён', line: '✅ Контакт разрешён' } : { note: 'Контакт запрещён', line: '🚫 Контакт запрещён' };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // already decided in the console, or gone: the card is settled with what happened
    if (e instanceof TeamError && e.status === 409) return { note: msg, line: `Уже не ждёт: ${msg}` };
    if (e instanceof TeamError && e.status === 404) return { note: msg, line: `Не найдено: ${msg}` };
    return { note: `Не вышло: ${msg}`.slice(0, 190), line: null };
  }
}

/** Whether a reply to this card is a rejection with a reason: the card's reject button (a message's or a guard card's). */
export const rejectOf = (datas: string[]): string | null => datas.find((x) => x.startsWith('m-:') || x.startsWith('gr:')) ?? null;

// ------------------------------------------------------------------ the guard's stopped commands

const AXIS_RU: Record<string, string> = { action: 'действие', place: 'место', reversibility: 'обратимость', scope: 'охват' };
const BY_RU = { parser: 'парсер', model: 'служебная модель' };

/** The card of a stopped command for the owner's chat: what it is, who runs it where, and the answers it offers. */
export function guardCard(team: Team, cardId: string, publicUrl: string): Card | null {
  const c = team.guardCards.get(cardId);
  if (c.status !== 'open') return null;
  const project = team.db.get<{ name: string }>('projects', c.projectId)?.name;
  const agent = team.db.get<{ alias: string }>('agents', c.agentId)?.alias ?? c.agentId;
  const task = c.taskId ? team.db.get<{ title: string }>('tasks', c.taskId) : undefined;
  const o = team.guardCards.options(c);
  const parts = (c.parts ?? []).filter((p) => p.class === c.class).slice(0, 3)
    .map((p) => `  ${clip(p.text, 200)}: ${Object.entries(p.axes ?? {}).map(([k, v]) => `${AXIS_RU[k] ?? k} ${v ?? '?'}`).join(', ')}`);
  const lines = [
    `aya${project ? ` · ${project}` : ''}`,
    `Команда остановлена, карточка №${c.id}${c.stops > 1 ? ` (повтор ${c.stops})` : ''}`,
    `Агент: ${agent} (${c.role})`,
    task ? `Задача: ${c.taskId} «${task.title}»` : 'Задача: нет',
    `Хост: ${c.hosts.length ? c.hosts.join(', ') : '—'}${c.repo ? ` · репозиторий: ${c.repo}` : ''}`,
    `Класс: ${c.class} (дал ${BY_RU[c.classBy] ?? c.classBy}${c.classBy === 'model' ? `, парсер: ${c.parserClass}` : ''})`,
    ...(parts.length ? ['Оси:', ...parts] : []),
    c.description ? `Объяснение агента: ${clip(c.description, 500)}` : '',
    '',
    clip(c.command, DRAFT),
    '',
    `${!grantKindsFor({ klass: c.class, modelClass: c.modelClass }).includes('task') ? 'Для этого класса доступно только «один раз». ' : !o.task ? 'Нет открытой задачи: «на задачу» недоступно. ' : ''}Ответь на это сообщение текстом, чтобы отклонить с комментарием. Карточка в консоли: ${consoleLink(team, publicUrl, 'guard', c.projectId)}`,
  ];
  const first: Button[] = [{ text: '✅ Один раз', data: `go:${c.id}` }];
  if (o.task) first.push({ text: '📌 На задачу', data: `gt:${c.id}` });
  const second: Button[] = [];
  if (o.always) second.push({ text: '♾ Разрешать всегда', data: `ga:${c.id}` });
  second.push({ text: '❌ Отклонить', data: `gr:${c.id}` });
  return { text: lines.filter((l, i) => l !== '' || lines[i - 1] !== '').join('\n'), buttons: [first, second, [{ text: '💬 Объяснить', data: `ge:${c.id}` }]] };
}

type GuardKey = 'o' | 't' | 'r' | 'a' | 'A' | 'e';
const PRESS: Record<'o' | 't' | 'r' | 'A', CardAction> = { o: 'once', t: 'task', r: 'reject', A: 'always' };

async function guardPress(team: Team, key: GuardKey, id: string, reason?: string): Promise<Outcome> {
  const c = team.guardCards.get(id);
  if (key === 'e') {
    const after = await team.guardCards.explain(id);
    return { note: 'Готово', line: null, card: { text: `Карточка №${c.id}, мнение модели (${after.explainModel ?? 'служебная модель'}), на решение не влияет:\n\n${after.explanation}`, buttons: [] } };
  }
  if (c.status !== 'open') return { note: 'Уже решено', line: `Уже не ждёт: по карточке уже решено (${c.status})` };
  if (key === 'a') {
    // checked here too, so a confirmation is never offered for what the server would refuse
    if (!team.guardCards.options(c).always) return { note: `Для класса ${c.class} «разрешать всегда» недоступно`, line: null };
    return { note: 'Подтверди', line: null, card: { text: `Разрешать всегда класс «${c.class}»? Для всех ролей это будет уровень 3: такие команды пойдут сразу, тебе придёт только выборка. Уровень проекта может это только ужесточить. Команда по карточке №${c.id} пройдёт один раз.`, buttons: [[{ text: '♾ Да, разрешать всегда', data: `gA:${c.id}` }]] } };
  }
  const action = PRESS[key];
  const after = team.guardCards.press(id, action, action === 'reject' ? (reason?.trim() || null) : null);
  const line = { once: '✅ Разрешено один раз', task: '📌 Разрешено на задачу', always: `♾ «${after.class}» разрешено всегда, команда пройдёт один раз`, rejected: `❌ Отклонено${reason?.trim() ? `: ${reason.trim()}` : ''}`, open: '' }[after.status];
  return { note: line.slice(0, 190), line };
}
