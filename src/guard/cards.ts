import { newId, now } from '../db.js';
import { OWNER, TeamError, type Team } from '../team.js';
import type { OwnerAsk } from '../approvals.js';
import { isIrreversible, type ClassId } from './axes.js';
import type { Part } from './classify.js';
import type { DecideCtx } from './decide.js';
import { CLOSED_TASK_STATUSES, grantKindsFor } from './grants.js';
import { finalVerdict, type GuardCheckRow } from './hook.js';
import { EXPLAIN_TIMEOUT_MS, type Explainer } from './model.js';
import { allowAlwaysAllowed } from './table.js';

/**
 * The owner's cards of stopped commands (guard=table). A card is built from the check log alone, masked, with no
 * model call: the command, where it runs, who runs it and why, its class with the axes and who gave the class. The
 * owner answers with a button: once, for this task, reject with a comment, allow always; the agent is woken with the
 * answer. "Explain" asks the service model to retell the command; its answer is kept apart and decides nothing.
 */

export type CardStatus = 'open' | 'once' | 'task' | 'always' | 'rejected';
export type CardAction = 'once' | 'task' | 'reject' | 'always';
export interface GuardCardRow {
  id: string; checkId: string; createdAt: string;
  agentId: string; role: string; projectId: string; taskId: string | null;
  command: string; commandHash: string; description: string | null; hosts: string[]; repo: string | null;
  class: ClassId; parserClass: ClassId; modelClass: ClassId | null; classBy: 'parser' | 'model'; parts: Part[];
  status: CardStatus; stops: number; comment: string | null; resolvedAt: string | null; resolvedBy: string | null;
  explanation: string | null; explainedAt: string | null; explainModel: string | null;
}

/** What the buttons of a card depend on. */
export interface CardFacts { klass: ClassId; modelClass: ClassId | null; taskId: string | null; taskOpen: boolean }
export type CardOptions = Record<CardAction, boolean>;

/**
 * The ONE place that says which answers a card offers; every press is checked against it again on the server.
 * Once and reject: always. For this task: a class that may get a task grant (not irreversible, by the final class or
 * the model's), and an open task of the turn. Allow always: where the class table lets the toggle on, never for an
 * irreversible class. Change the rule here and the console, Telegram and the server follow.
 */
export function cardOptions(c: CardFacts): CardOptions {
  const kinds = grantKindsFor({ klass: c.klass, modelClass: c.modelClass });
  const irreversible = isIrreversible(c.klass) || isIrreversible(c.modelClass);
  return {
    once: true,
    task: kinds.includes('task') && !!c.taskId && c.taskOpen,
    always: !irreversible && allowAlwaysAllowed(c.klass),
    reject: true,
  };
}

/** How many level-1 stops in a row on one task make a report to the owner. */
export const SERIES = 3;
const PASSED = "('run','run_review','passed_once','passed_task')";

export class GuardCards {
  /** The service model for "Explain"; set by the runtime, replaced in tests. */
  explainer: Explainer | null = null;
  constructor(private team: Team) {}

  get(id: string): GuardCardRow {
    const c = this.team.db.get<GuardCardRow>('guard_cards', id);
    if (!c) throw new TeamError('карточка не найдена', 404);
    return c;
  }
  private taskOpen(taskId: string | null): boolean {
    if (!taskId) return false;
    const t = this.team.db.get<{ status: string }>('tasks', taskId);
    return !!t && !(CLOSED_TASK_STATUSES as readonly string[]).includes(t.status);
  }
  /** The answers this card offers now. */
  options(card: GuardCardRow): CardOptions {
    return cardOptions({ klass: card.class, modelClass: card.modelClass, taskId: card.taskId, taskOpen: this.taskOpen(card.taskId) });
  }

  /**
   * A stopped command: a new card, or the open card of the same agent and command with one stop more. Then the series
   * of stops on the task is checked. Synchronous, so two hooks side by side cannot both see the third stop.
   */
  open(ctx: DecideCtx, req: { why: string; guardRowId: string }): GuardCardRow {
    const { db } = this.team;
    const parser = db.get<GuardCheckRow>('guard_checks', req.guardRowId);
    if (!parser) throw new TeamError('строка журнала не найдена', 404);
    const final = finalVerdict(db, req.guardRowId) ?? parser;
    const modelClass = typeof ctx.modelClass === 'string' ? ctx.modelClass as ClassId : null;
    const snapshot = {
      checkId: parser.id, command: parser.command, class: final.class, parserClass: parser.class, modelClass, classBy: (final.source === 'model' ? 'model' : 'parser') as GuardCardRow['classBy'],
      parts: final.parts ?? [], description: typeof ctx.description === 'string' ? ctx.description : null,
      hosts: Array.isArray(ctx.hosts) ? (ctx.hosts as unknown[]).filter((h): h is string => typeof h === 'string') : [],
      repo: typeof ctx.repo === 'string' ? ctx.repo : null,
    };
    const same = db.one<GuardCardRow>('guard_cards', "agent_id = ? AND command_hash = ? AND status = 'open' ORDER BY created_at DESC", ctx.agentId, ctx.hash);
    let card: GuardCardRow;
    if (same) {
      // the latest stop is what the owner answers: its classification replaces the earlier one
      db.update('guard_cards', same.id, { ...snapshot, stops: same.stops + 1, taskId: ctx.taskId ?? same.taskId });
      card = this.get(same.id);
    } else {
      card = {
        id: newId('gk'), createdAt: now(), agentId: ctx.agentId, role: ctx.role, projectId: ctx.projectId, taskId: ctx.taskId, commandHash: ctx.hash, ...snapshot,
        status: 'open', stops: 1, comment: null, resolvedAt: null, resolvedBy: null, explanation: null, explainedAt: null, explainModel: null,
      };
      db.insert('guard_cards', card);
    }
    const alias = this.team.db.get<{ alias: string }>('agents', ctx.agentId)?.alias ?? ctx.agentId;
    this.team.emit({ type: 'guard.card_opened', projectId: ctx.projectId, actor: { kind: 'agent', id: ctx.agentId }, taskId: ctx.taskId,
      summary: `Команда ${alias} остановлена (${card.class}), карточка №${card.id}${same ? `, повтор ${card.stops}` : ''}: ${card.command.replace(/\s+/g, ' ').slice(0, 200)}`,
      payload: { cardId: card.id, checkId: parser.id, reused: !!same, why: req.why } });
    if (ctx.taskId) this.series(ctx.agentId, ctx.taskId, parser.id);
    return card;
  }

  /**
   * Three level-1 stops of an agent in a row on one task: one report to the owner. A row is a stop whose decision is
   * `ask_owner` (the stop being decided now is still `pending`); a command of that agent on the task that ran, or a
   * card on the task the owner approved, starts the count again. Only the third stop reports.
   */
  private series(agentId: string, taskId: string, current: string) {
    const { db } = this.team;
    const ran = db.query<{ at: string | null }>(`SELECT MAX(at) at FROM guard_checks WHERE agent_id = ? AND task_id = ? AND source = 'parser' AND decision IN ${PASSED}`, agentId, taskId)[0]?.at ?? '';
    const ok = db.query<{ at: string | null }>("SELECT MAX(resolved_at) at FROM guard_cards WHERE agent_id = ? AND task_id = ? AND status IN ('once','task','always')", agentId, taskId)[0]?.at ?? '';
    const since = ran > ok ? ran : ok;
    const stops = db.query<{ id: string; command: string }>("SELECT id, command FROM guard_checks WHERE agent_id = ? AND task_id = ? AND source = 'parser' AND (decision = 'ask_owner' OR id = ?) AND at > ? ORDER BY at, id", agentId, taskId, current, since);
    if (stops.length !== SERIES) return;
    const a = this.team.agent(agentId); const t = db.get<{ title: string }>('tasks', taskId);
    const cards = db.query<{ id: string }>("SELECT id FROM guard_cards WHERE agent_id = ? AND task_id = ? AND status = 'open' ORDER BY created_at", agentId, taskId).map((r) => `№${r.id}`);
    const text = `Связист: ${SERIES} команды подряд остановлены по задаче ${taskId}${t ? ` «${t.title}»` : ''}, работа ${a.alias} стоит. Остановлены:\n${stops.map((s) => `- ${s.command.replace(/\s+/g, ' ').slice(0, 200)}`).join('\n')}${cards.length ? `\nОткрытые карточки: ${cards.join(', ')}.` : ''}`;
    this.team.emit({ type: 'agent.report', projectId: a.projectId, actor: { kind: 'agent', id: a.id }, taskId, summary: `${a.alias}: ${text.replace(/\s+/g, ' ').slice(0, 600)}`, payload: { text, guardSeries: true } });
  }

  /**
   * The owner's answer. The card must still be open (else 409) and the answer offered by `cardOptions` now (else 400),
   * whatever the button showed. The agent is woken with the answer.
   */
  press(id: string, action: CardAction, comment?: string | null): GuardCardRow {
    const card = this.get(id);
    if (card.status !== 'open') throw new TeamError(`по карточке №${card.id} уже решено`, 409);
    if (!this.options(card)[action]) throw new TeamError(action === 'task' ? 'для этой карточки «на задачу» недоступно' : action === 'always' ? `для класса ${card.class} «разрешать всегда» недоступно` : 'это действие недоступно');
    const text = comment?.trim() || null;
    let status: CardStatus;
    this.team.db.tx(() => {
      if (action === 'once') { this.team.guardGrantStore.issue(card, 'once'); status = 'once'; }
      else if (action === 'task') { this.team.guardGrantStore.issue(card, 'task'); status = 'task'; }
      else if (action === 'always') {
        this.team.guardTable.setAllowAlways(card.class, true);
        // the repeat passes even where a project's own level keeps the class at 1
        this.team.guardGrantStore.issue(card, 'once'); status = 'always';
      } else status = 'rejected';
      this.team.db.update('guard_cards', card.id, { status, comment: action === 'reject' ? (text ?? 'Владелец отклонил без комментария.') : text, resolvedAt: now(), resolvedBy: 'owner' });
    });
    const after = this.get(card.id);
    const alias = this.team.db.get<{ alias: string }>('agents', card.agentId)?.alias ?? card.agentId;
    const what = { once: 'разрешено один раз', task: 'разрешено на задачу', always: `«${card.class}» разрешено всегда`, rejected: 'отклонено', open: '' }[after.status];
    this.team.emit({ type: 'guard.card_resolved', projectId: card.projectId, actor: OWNER, taskId: card.taskId, summary: `Карточка №${card.id} (${alias}): ${what}${action === 'reject' && after.comment ? `: ${after.comment.slice(0, 200)}` : ''}`, payload: { cardId: card.id, action, status: after.status } });
    this.team.wake(card.agentId, 'guard_card', { cardId: card.id, action, ...(card.taskId ? { taskId: card.taskId } : {}) }, `guard-card:${card.id}`);
    return after;
  }

  /** The service model's retelling of the masked command, kept with the card. Changes no level, status or decision. */
  async explain(id: string): Promise<GuardCardRow> {
    const card = this.get(id);
    const ex = this.explainer;
    if (!ex) throw new TeamError('служебная модель недоступна', 503);
    const ac = new AbortController(); const timer = setTimeout(() => ac.abort(), EXPLAIN_TIMEOUT_MS);
    let text: string | null = null;
    try { text = await ex.explain(card.command, ac.signal); } catch (e) { throw new TeamError(`модель не ответила: ${e instanceof Error ? e.message : String(e)}`, 502); } finally { clearTimeout(timer); }
    if (!text?.trim()) throw new TeamError('модель не дала ответа', 502);
    this.team.db.update('guard_cards', card.id, { explanation: text.trim(), explainedAt: now(), explainModel: ex.model });
    return this.get(card.id);
  }

  /** The cards of a project, open first, then the latest answered; each with its answers and who and what it is about. */
  list(projectId: string, status: 'open' | 'all' = 'open', limit = 50) {
    const { db } = this.team;
    const rows = db.all<GuardCardRow>('guard_cards', `project_id = ?${status === 'open' ? " AND status = 'open'" : ''} ORDER BY status = 'open' DESC, COALESCE(resolved_at, created_at) DESC LIMIT ${Math.max(1, Math.min(200, Math.floor(limit)))}`, projectId);
    return rows.map((c) => this.view(c));
  }
  view(c: GuardCardRow) {
    const { db } = this.team;
    const agent = db.get<{ alias: string }>('agents', c.agentId);
    const task = c.taskId ? db.get<{ title: string; status: string }>('tasks', c.taskId) : undefined;
    // only «once» because of the class (irreversible), not because the task is missing or closed
    const onlyOnce = !grantKindsFor({ klass: c.class, modelClass: c.modelClass }).includes('task');
    return { ...c, onlyOnce, agent: agent?.alias ?? c.agentId, task: task ? { id: c.taskId, title: task.title, status: task.status } : null, options: c.status === 'open' ? this.options(c) : { once: false, task: false, always: false, reject: false } };
  }
}

/**
 * The owner's card as the answer to a stopped shell command: `Team.ownerAsks.shell`. Other kinds of call have their
 * own ask (an outside call: part 5's `approvalsAsk`).
 */
export function guardShellAsk(team: Team): OwnerAsk {
  return {
    async ask(ctx, req) {
      if (ctx.call.kind !== 'shell') throw new TeamError(`карточка связиста только для команд shell, не для «${ctx.call.kind}»`);
      return { requestId: team.guardCards.open(ctx, req).id };
    },
  };
}
