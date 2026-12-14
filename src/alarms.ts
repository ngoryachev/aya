import fs from 'node:fs';
import path from 'node:path';
import { newId, now } from './db.js';
import { SYSTEM, TeamError, type Team } from './team.js';
import type { Alarm } from './types.js';

/** Plays a sound with a notice the owner can stop it from; resolves when it is over. */
export type Ringer = (r: { sound: string; seconds: number; title: string; text: string }) => Promise<void>;

const SOUND_FILE = /\.(mp3|ogg|oga|wav|flac)$/i;
/** An alarm whose minute passed longer ago than this (the service was down) is not rung late: it is missed. */
const LATE_MS = 10 * 60_000;

/**
 * Alarms: an agent sets one for a minute, and at that minute the service plays a sound on the owner's computer by
 * itself, so a call that starts now is heard now, not when a turn gets round to it. The sounds are files in a
 * folder the owner can add his own to.
 */
export class Alarms {
  ringer: Ringer | null = null;
  dir: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  constructor(private team: Team) {}

  /** The sounds there are, by file name. */
  sounds(): string[] {
    if (!this.dir) return [];
    try { return fs.readdirSync(this.dir).filter((f) => SOUND_FILE.test(f)).sort(); } catch { return []; }
  }

  private sound(name?: string | null): string {
    const all = this.sounds();
    if (!this.ringer || !all.length) throw new TeamError('звука на компьютере владельца нет: будильник не подключён');
    if (!name) return all.includes('siren.wav') ? 'siren.wav' : all[0]!;
    const found = all.find((f) => f === name || f.replace(SOUND_FILE, '') === name);
    if (!found) throw new TeamError(`звука «${name}» нет; есть: ${all.join(', ')}`);
    return found;
  }

  set(agentId: string, input: { at: Date; title: string; text?: string; sound?: string | null; seconds?: number | null }): { alarm: Alarm; added: boolean } {
    const a = this.team.agent(agentId);
    if (Number.isNaN(input.at.getTime())) throw new TeamError('время будильника не разобрано: нужно вида 2026-12-03T09:00');
    if (input.at.getTime() < Date.now() - 60_000) { const n = new Date(); throw new TeamError(`это время уже прошло: сейчас ${String(n.getHours()).padStart(2, '0')}:${String(n.getMinutes()).padStart(2, '0')} по местному времени сервера`); }
    const sound = this.sound(input.sound); const seconds = Math.max(3, Math.min(Math.round(input.seconds ?? 15), 60));
    const at = input.at.toISOString(); const title = input.title.trim();
    const same = this.team.db.one<Alarm>('alarms', "agent_id = ? AND at = ? AND title = ? AND status = 'set'", a.id, at, title);
    if (same) return { alarm: same, added: false };
    const al: Alarm = { id: newId('al'), projectId: a.projectId, agentId: a.id, at, title, text: input.text?.trim() ?? '', sound, seconds, status: 'set', createdAt: now(), rangAt: null };
    this.team.db.insert('alarms', al);
    this.team.emit({ type: 'alarm.set', projectId: a.projectId, actor: { kind: 'agent', id: a.id }, summary: `${a.alias}: будильник «${title}» на ${input.at.toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })}`, payload: { alarmId: al.id } });
    return { alarm: al, added: true };
  }

  list(agentId: string): Alarm[] { return this.team.db.all<Alarm>('alarms', "agent_id = ? AND status = 'set' ORDER BY at", agentId); }

  cancel(agentId: string, id: string): Alarm {
    const al = this.team.db.get<Alarm>('alarms', id);
    if (!al || al.agentId !== agentId) throw new TeamError(`будильника ${id} нет`);
    if (al.status !== 'set') return al;
    this.team.db.update('alarms', id, { status: 'cancelled' });
    return this.team.db.get<Alarm>('alarms', id)!;
  }

  /** Rings what is due; what was due long ago, while the service was down, is marked missed. */
  tick(at = Date.now()) {
    for (const al of this.team.db.all<Alarm>('alarms', "status = 'set' AND at <= ? ORDER BY at", new Date(at).toISOString())) {
      if (at - Date.parse(al.at) > LATE_MS || !this.ringer || !this.dir) { this.team.db.update('alarms', al.id, { status: 'missed' }); continue; }
      this.team.db.update('alarms', al.id, { status: 'rang', rangAt: now() });
      this.team.emit({ type: 'alarm.rang', projectId: al.projectId, actor: SYSTEM, summary: `Будильник: ${al.title}`, payload: { alarmId: al.id } });
      void this.ringer({ sound: path.join(this.dir, al.sound), seconds: al.seconds, title: al.title, text: al.text }).catch((e) => {
        this.team.db.update('alarms', al.id, { status: 'failed' });
        this.team.emit({ type: 'gateway.error', projectId: al.projectId, actor: SYSTEM, summary: `Будильник «${al.title}» не прозвенел: ${e instanceof Error ? e.message : String(e)}`, payload: { alarmId: al.id } });
      });
    }
  }

  start(everyMs = 10_000) { this.stop(); this.timer = setInterval(() => { try { this.tick(); } catch (e) { console.warn(`[aya] alarms: ${e instanceof Error ? e.message : String(e)}`); } }, everyMs); this.timer.unref(); }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }
}
