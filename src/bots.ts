import type { Team } from './team.js';
import type { Agent, Project } from './types.js';
import { OwnerNotifier, TelegramTarget, type NotifyTarget } from './notify.js';

/** What a bot needs from Telegram; replaced in tests. */
export interface BotApi {
  updates(token: string, offset: number, timeoutSec: number, signal: AbortSignal): Promise<BotUpdate[]>;
  target(token: string, chatId: string): NotifyTarget;
  /** The bot's own @username, for telling an agent where to look. */
  username(token: string): Promise<string | null>;
}
/** A message the bot got. `voice`: a voice or round video message, with its length in seconds and when it was sent. */
export interface BotUpdate { updateId: number; chatId: string; text: string | null; voice?: { seconds: number; at: string } | null }

export const telegramApi: BotApi = {
  async updates(token, offset, timeoutSec, signal) {
    const r = await fetch(`https://api.telegram.org/bot${token}/getUpdates?offset=${offset}&timeout=${timeoutSec}&allowed_updates=%5B%22message%22%5D`, { signal });
    if (!r.ok) throw new Error(`telegram: ${r.status} ${(await r.text()).slice(0, 200)}`);
    const body = await r.json() as { result?: { update_id: number; message?: { chat?: { id?: number }; date?: number; text?: string; caption?: string; voice?: { duration?: number }; video_note?: { duration?: number } } }[] };
    return (body.result ?? []).map((u) => {
      const m = u.message; const v = m?.voice ?? m?.video_note;
      return { updateId: u.update_id, chatId: String(m?.chat?.id ?? ''), text: m?.text ?? m?.caption ?? null, voice: v ? { seconds: v.duration ?? 0, at: new Date((m?.date ?? 0) * 1000).toISOString() } : null };
    });
  },
  target: (token, chatId) => new TelegramTarget(token, chatId),
  async username(token) {
    try { const r = await fetch(`https://api.telegram.org/bot${token}/getMe`); const b = await r.json() as { result?: { username?: string } }; return b.result?.username ?? null; } catch { return null; }
  },
};

/**
 * A project may have its own Telegram bot. What the owner writes there goes to the project's head agent as the
 * owner's word, and what the project's team has for the owner goes there instead of the common chat: answers and
 * reports whole. Only the one chat set for the project is listened to; anything else the bot gets is dropped.
 * The token is not in the database: the project names the owner's key (or variable of the service) that holds it.
 */
export class ProjectBots {
  private running = new Map<string, { key: string; stop: AbortController; notifier: OwnerNotifier }>();
  private timer: NodeJS.Timeout | null = null;

  constructor(private team: Team, private publicUrl: string, private api: BotApi = telegramApi, private secret: (name: string) => string | undefined = (n) => team.secret(n)) {}

  /** The projects whose bot can work: set up, with its token in the environment. The owner's common chat leaves them out. */
  hasBot = (projectId: string | null): boolean => !!projectId && this.running.has(projectId);

  start(checkMs = 30_000) {
    this.sync();
    this.timer = setInterval(() => this.sync(), checkMs); this.timer.unref();
  }
  stop() {
    if (this.timer) clearInterval(this.timer); this.timer = null;
    for (const id of [...this.running.keys()]) this.drop(id);
  }

  /** Starts the bots that were set up and stops the ones that were taken off or changed. */
  sync() {
    const want = new Map<string, Project>();
    for (const p of this.team.db.all<Project>('projects', 'telegram IS NOT NULL')) if (p.telegram && this.secret(p.telegram.tokenEnv)) want.set(p.id, p);
    for (const id of [...this.running.keys()]) { const p = want.get(id); if (!p || this.running.get(id)!.key !== key(p, this.secret(p.telegram!.tokenEnv)!)) this.drop(id); }
    for (const p of want.values()) if (!this.running.has(p.id)) this.run(p);
  }

  private run(p: Project) {
    const { tokenEnv, chatId } = p.telegram!; const token = this.secret(tokenEnv)!;
    const stop = new AbortController();
    const target = this.api.target(token, chatId);
    const notifier = new OwnerNotifier(this.team, target, this.publicUrl, 3000, { only: (id) => id === p.id, full: true });
    this.running.set(p.id, { key: key(p, token), stop, notifier });
    void this.listen(p.id, token, chatId, target, stop.signal);
  }
  private drop(id: string) { const r = this.running.get(id); if (!r) return; r.stop.abort(); r.notifier.close(); this.running.delete(id); }

  private async listen(projectId: string, token: string, chatId: string, target: NotifyTarget, signal: AbortSignal) {
    const offsetKey = `bot.offset.${projectId}`;
    let failures = 0;
    while (!signal.aborted) {
      try {
        const offset = Number(this.team.db.setting(offsetKey) ?? 0);
        const updates = await this.api.updates(token, offset, 50, signal);
        failures = 0;
        for (const u of updates) {
          this.team.db.setSetting(offsetKey, String(u.updateId + 1));
          if (u.chatId !== chatId) continue;   // somebody else found the bot
          await this.take(projectId, u, token, target);
        }
      } catch (e) {
        if (signal.aborted) return;
        failures++;
        if (failures === 1 || failures % 30 === 0) console.warn(`[aya] project bot: ${e instanceof Error ? e.message : String(e)}`);
        await new Promise((r) => setTimeout(r, Math.min(60_000, 2000 * failures)));
      }
    }
  }

  private async take(projectId: string, u: BotUpdate, token: string, target: NotifyTarget) {
    const say = (t: string) => target.send(t).catch(() => {});
    const head = this.head(projectId);
    if (!head) { await say('В этом проекте нет агентов: сообщение некому передать.'); return; }
    if (u.voice) {
      // the bot cannot hear; an agent that reads the owner's own chats (with Telegram's own transcription) can find it there
      const bot = await this.api.username(token);
      const note = `[Голосовое сообщение владельца, ${u.voice.seconds} с, отправлено ${u.voice.at}, в его чате с ботом${bot ? ` @${bot}` : ''}.] Если можешь читать чаты владельца, найди его там и расшифруй, потом действуй по нему. Если не можешь, попроси владельца написать текстом.${u.text?.trim() ? ` Подпись: ${u.text.trim()}` : ''}`;
      this.team.ownerNote(head.id, note, null, 'telegram');
      return;
    }
    if (!u.text?.trim()) { await say('Пока понимаю только текст и голосовые: напиши, пожалуйста, словами.'); return; }
    this.team.ownerNote(head.id, u.text.trim(), null, 'telegram');
  }

  /** Whom the owner's word in the project's chat goes to: the agent nobody in the team is above, the earliest one. */
  private head(projectId: string): Agent | undefined {
    return this.team.db.all<Agent>('agents', 'project_id = ? AND reports_to IS NULL ORDER BY created_at, id', projectId)[0];
  }
}

/** What a running bot depends on: a changed token or chat restarts it. */
const key = (p: Project, token: string) => `${p.telegram!.tokenEnv}:${p.telegram!.chatId}:${token}`;
