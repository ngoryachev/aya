import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import type { TeamEvent } from './types.js';
import type { Team } from './team.js';
import { approvalCard, chooseCard, classifyCard, guardCard, pauseButtons, type Button } from './approvals.js';
import { consoleLink } from './login-pass.js';

/** Where the owner is told that something needs them; buttons go under the message where the chat has them. */
export interface NotifyTarget { send(text: string, buttons?: Button[][]): Promise<void> }

export class TelegramTarget implements NotifyTarget {
  constructor(private token: string, private chatId: string) {}

  /** The bot the local sdlc server already uses: its token and chat. One-way sends only, so the two do not interfere. */
  static fromSdlc(home = process.env.SDLC_HOME ?? path.join(os.homedir(), '.sdlc')): TelegramTarget {
    const { token, chat } = TelegramTarget.sdlc(home);
    if (!token || !chat) throw new Error('sdlc has no Telegram bot configured (token or chat_id is missing)');
    return new TelegramTarget(token, chat);
  }
  /** What sdlc has set for its bot; the owner's chat is the same for a bot of aya's own. */
  static sdlc(home = process.env.SDLC_HOME ?? path.join(os.homedir(), '.sdlc')): { token: string | null; chat: string | null } {
    const cfgFile = path.join(home, 'config.yaml'); const envFile = path.join(home, 'env');
    const cfg = (fs.existsSync(cfgFile) ? YAML.parse(fs.readFileSync(cfgFile, 'utf8')) : {}) as { telegram?: { bot_token?: string; chat_id?: string | number } };
    const fromEnv = fs.existsSync(envFile) ? /^SDLC_TELEGRAM_TOKEN=(.+)$/m.exec(fs.readFileSync(envFile, 'utf8'))?.[1]?.trim().replace(/^["']|["']$/g, '') : undefined;
    const chat = cfg.telegram?.chat_id;
    return { token: fromEnv ?? cfg.telegram?.bot_token ?? null, chat: chat == null ? null : String(chat) };
  }

  async send(text: string, buttons?: Button[][]) {
    const markup = buttons?.length ? { reply_markup: { inline_keyboard: buttons.map((row) => row.map((b) => ({ text: b.text, callback_data: b.data }))) } } : {};
    const r = await fetch(`https://api.telegram.org/bot${this.token}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: this.chatId, text: text.slice(0, 3900), disable_web_page_preview: true, ...markup }), signal: AbortSignal.timeout(15_000) });
    if (!r.ok) throw new Error(`telegram: ${r.status} ${(await r.text()).slice(0, 200)}`);
  }
}

export interface NotifierOptions {
  /** Only the events of the projects this lets through: the owner's common chat leaves out the projects that have a bot of their own. */
  only?: (projectId: string | null) => boolean;
  /** A project's own chat: answers and reports are sent whole. */
  full?: boolean;
  /**
   * The chat's bot reads the owner's presses: a message to approve comes on its own with its whole text and buttons,
   * a contact to allow too, instead of a line with a link to the console.
   */
  actions?: boolean;
}

/**
 * Tells the owner, outside the console, about what waits for them: decisions to classify or make, messages and
 * contacts to approve, blocked work, and a few milestones. Events are gathered for a few seconds into one message.
 */
export class OwnerNotifier {
  private lines = new Map<string, string[]>();
  private timer: NodeJS.Timeout | null = null;
  private off: () => unknown;
  constructor(private team: Team, private target: NotifyTarget, private publicUrl: string, private delayMs = 5000, private opts: NotifierOptions = {}) { this.off = team.onEvent((e) => this.onEvent(e)); }
  /** Stops listening; what is gathered is dropped. */
  close() { this.off(); if (this.timer) clearTimeout(this.timer); this.timer = null; this.lines.clear(); }

  private line(e: TeamEvent): { text: string; page: string } | null {
    const p = e.payload as Record<string, any>;
    switch (e.type) {
      case 'decision.candidate': return null;   // decided below, once autonomy had its say
      case 'decision.classified': { if (!e.decisionId) return null; const d = this.team.decisions.get(e.decisionId); return d.status === 'awaiting' && d.decider?.kind === 'owner' ? { text: `Решение ждёт твоего выбора: «${d.title}»`, page: 'decisions' } : null; }
      case 'decision.resolved': { if (!e.decisionId) return null; const d = this.team.decisions.get(e.decisionId); return d.needsReview && !d.reviewed ? { text: `Принято без тебя, посмотри: ${e.summary}`, page: 'decisions' } : null; }
      case 'decision.escalated': case 'decision.reply_unparsed': return { text: e.summary, page: 'decisions' };
      case 'gateway.approval_needed': { const m = this.team.gateway.message(p.messageId); const who = m.agentId ? this.team.agent(m.agentId).alias : ''; if (m.kind === 'read') return { text: `Запрос на чтение Slack ждёт одобрения: ${who}`, page: 'messages' }; if (m.action?.type === 'outside_call') return { text: `Вызов коннектора ждёт одобрения: ${who} → ${m.action.server} / ${m.action.tool}`, page: 'messages' }; const to = m.personaId ? this.team.persona(m.personaId).name : m.action?.type === 'tracker_update' ? `трекер ${m.action.key}` : m.action?.type === 'tracker_create' ? `трекер ${m.action.project}, новая задача` : m.action ? 'канал ревью' : ''; return { text: `Сообщение ждёт одобрения: ${who} → ${to}`, page: 'messages' }; }
      case 'gateway.contact_requested': return { text: e.summary, page: 'messages' };
      case 'person.proposed': return { text: e.summary, page: 'inbox' };
      case 'quota.hold': case 'quota.released': case 'executor.updated': case 'executor.update_failed': return { text: e.summary, page: 'feed' };
      case 'task.status': return p.to === 'blocked' ? { text: `Задача заблокирована: ${e.summary}`, page: 'tasks' } : null;
      case 'runtime.budget_exhausted': case 'runtime.rate_limited': case 'agent.run_failed': return { text: e.summary, page: 'team' };
      case 'package.result': case 'task.merged': case 'pr.landed': return { text: e.summary, page: 'tasks' };
      case 'assignment.answered': return { text: e.summary, page: 'inbox' };
      // an escalation the assistant got comes to the owner only if it needs him, from the assistant himself
      case 'gap.reported': return p.escalated ? null : { text: e.summary, page: 'inbox' };
      case 'agent.report': return { text: e.summary, page: 'inbox' };
      // compressed memory: the first pass waits for the owner's look at the rules (one line for every section of a
      // pass), passes keep failing, the spend limit, a size over its limit, a dispute only the owner can settle
      case 'memory.review_needed': case 'memory.budget_exhausted': return { text: e.summary, page: 'knowledge' };
      case 'memory.compress_failed': case 'memory.limit': case 'memory.dispute': return { text: e.summary, page: p.scope === 'agent' ? 'team' : 'overview' };
      default: return null;
    }
  }

  private onEvent(e: TeamEvent) {
    if (this.opts.only && !this.opts.only(e.projectId)) return;
    if (this.opts.full && this.fullText(e)) return;
    if (this.opts.actions && (e.type === 'gateway.approval_needed' || e.type === 'gateway.contact_requested')) {
      let card = null;
      try { card = approvalCard(this.team, e, this.publicUrl); } catch { /* a notification must never break the change */ }
      if (card) { void this.sendWhole(card.text, card.buttons); return; }
    }
    if (e.type === 'pause.review_due') {
      // the daily review of the owner's pauses: one message of a project, whole, with a button row per item where the
      // bot reads presses; any other date is set in the console
      const p = e.payload as { text?: unknown; day?: unknown; pauseIds?: unknown };
      const text = typeof p.text === 'string' ? p.text : e.summary;
      let buttons: Button[][] = [];
      if (this.opts.actions && e.projectId) { try { if (typeof p.day === 'string' && Array.isArray(p.pauseIds)) buttons = pauseButtons(this.team, p.pauseIds.map(String), p.day); } catch { /* a notification must never break the change */ } }
      let link = '';
      try { link = `\nСнять или продлить до любой даты: ${consoleLink(this.team, this.publicUrl, 'tasks', e.projectId)}`; } catch { /* no link */ }
      void this.sendWhole(`${text}${link}`, buttons.length ? buttons : undefined);
      return;
    }
    if (e.type === 'guard.card_opened') {
      const p = e.payload as { cardId?: unknown; reused?: unknown };
      // a repeat of a command that already waits on an open card is not news
      if (p.reused || typeof p.cardId !== 'string') return;
      let card = null;
      if (this.opts.actions) { try { card = guardCard(this.team, p.cardId, this.publicUrl); } catch { /* a notification must never break the change */ } }
      if (card) void this.sendWhole(card.text, card.buttons);
      else this.push(e.projectId, e.summary, 'guard');
      return;
    }
    if (this.opts.actions && e.type === 'decision.classified' && e.decisionId) {
      // the decision is routed to its decider right after this event: the card is made once it waits for the owner
      const id = e.decisionId;
      setTimeout(() => {
        let card = null;
        try { card = chooseCard(this.team, id, this.publicUrl); } catch { /* a notification must never break the change */ }
        if (card) { void this.sendWhole(card.text, card.buttons); return; }
        let l: { text: string; page: string } | null = null;
        try { l = this.line(e); } catch { /* gone */ }
        if (l) this.push(e.projectId, l.text, l.page);
      }, 50).unref();
      return;
    }
    if (e.type === 'decision.candidate' && e.decisionId) {
      // autonomy may classify it right away; the owner is told only about what really waits for them
      const id = e.decisionId;
      setTimeout(() => {
        try {
          const d = this.team.decisions.get(id); if (d.status !== 'candidate') return;
          // where the bot reads the owner's presses, it is a card he can classify with a button
          const card = this.opts.actions ? classifyCard(this.team, id, this.publicUrl) : null;
          if (card) void this.sendWhole(card.text, card.buttons);
          else this.push(e.projectId, `Решение ждёт классификации: «${d.title}» (${this.team.agent(d.agentId).alias})`, 'decisions');
        } catch { /* gone */ }
      }, 50).unref();
      return;
    }
    let l: { text: string; page: string } | null = null;
    try { l = this.line(e); } catch { /* a notification must never break the change */ }
    if (l) this.push(e.projectId, l.text, l.page);
  }

  /**
   * In a chat of the project the owner talks to the team: an answer to the owner's word and a report come whole and
   * on their own, not as a line with a link to the console.
   */
  private fullText(e: TeamEvent): boolean {
    const p = e.payload as Record<string, any>;
    let text: string | null = null;
    if (e.type === 'agent.report') text = `${p.additionTo != null ? 'дополнение: ' : ''}${typeof p.text === 'string' ? p.text : e.summary}`;
    else if (e.type === 'assignment.answered') {
      // one turn that answers several of the owner's words at once is one answer: the chat gets it once, not per word
      if (p.runId) { const id = String(p.runId); if (this.answeredRuns.includes(id)) return true; this.answeredRuns = [...this.answeredRuns.slice(-49), id]; }
      text = (p.runId ? this.team.db.get<{ summary: string }>('agent_runs', String(p.runId))?.summary : null) || e.summary;
    }
    if (text === null) return false;
    const who = e.actorId ? this.team.db.get<{ alias: string }>('agents', e.actorId)?.alias : null;
    void this.sendWhole(`${who ? `${who}: ` : ''}${text}`.trim());
    return true;
  }
  /** The turns whose answer to the owner already went to the chat. */
  private answeredRuns: string[] = [];
  /** Pauses before sending a failed message again. */
  static retryMs = [2_000, 10_000, 30_000];
  /** One after another: the parts of a long answer must not mix with the next message. */
  private sending: Promise<void> = Promise.resolve();
  private sendWhole(text: string, buttons?: Button[][]): Promise<void> {
    this.sending = this.sending.then(async () => {
      for (let i = 0; i < text.length; i += 3800) {
        // the buttons go under the last part
        // a card with buttons is often the only way the owner learns a decision waits: a network blip must not lose it
        let sent = false;
        for (let attempt = 0; !sent; attempt++) {
          try { await this.target.send(text.slice(i, i + 3800), i + 3800 >= text.length ? buttons : undefined); sent = true; } catch (e) {
            console.error('[aya] notification failed:', e instanceof Error ? e.message : e);
            if (attempt >= OwnerNotifier.retryMs.length) return;
            await new Promise((r) => setTimeout(r, OwnerNotifier.retryMs[attempt]).unref?.());
          }
        }
      }
    });
    return this.sending;
  }

  private push(projectId: string | null, text: string, page: string) {
    const key = projectId ?? '';
    const list = this.lines.get(key) ?? []; list.push(`• ${text}\n  ${consoleLink(this.team, this.publicUrl, page, projectId)}`); this.lines.set(key, list);
    if (!this.timer) { this.timer = setTimeout(() => { void this.flush(); }, this.delayMs); this.timer.unref(); }
  }

  async flush() {
    if (this.timer) clearTimeout(this.timer); this.timer = null;
    const batches = [...this.lines.entries()]; this.lines.clear();
    for (const [projectId, list] of batches) {
      const name = projectId ? this.team.db.get<{ name: string }>('projects', projectId)?.name : null;
      try { await this.target.send(`aya${name ? ` · ${name}` : ''}\n${list.join('\n')}`); }
      catch (e) { console.error('[aya] notification failed:', e instanceof Error ? e.message : e); }
    }
  }
}
