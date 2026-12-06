import { describe, expect, it } from 'vitest';
import { makeTeam } from './fakes.js';
import { ProjectBots, type BotApi, type BotUpdate } from '../src/bots.js';
import { OwnerNotifier } from '../src/notify.js';
import { createProject } from '../src/seed.js';

/** A Telegram that hands out the queued updates once and records what the bot sends. */
function fakeApi() {
  const queue: BotUpdate[] = []; const sent: { token: string; chat: string; text: string }[] = []; const offsets: number[] = [];
  const api: BotApi = {
    async updates(_token, offset, _t, signal) {
      offsets.push(offset);
      await new Promise((r) => setTimeout(r, 5));
      if (signal.aborted) throw new Error('aborted');
      return queue.splice(0).filter((u) => u.updateId >= offset);
    },
    target: (token, chat) => ({ send: async (text) => { sent.push({ token, chat, text }); } }),
    username: async () => 'own_bot',
  };
  return { api, queue, sent, offsets };
}
const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));

describe('a project\'s own Telegram bot', () => {
  it('passes the owner\'s words to the head agent and sends back the whole answer; strangers and the other projects stay out', async () => {
    const c = makeTeam(); const t = fakeApi(); const common: string[] = [];
    const work = createProject(c.team, { name: 'Работа', goal: 'x', executor: 'fake', start: false });
    const own = createProject(c.team, { name: 'Своё', goal: 'x', executor: 'fake', start: false, team: [{ alias: 'Рита', role: 'pm' }, { alias: 'Помощник', role: 'developer', boss: 'Рита' }] });
    c.team.db.update('projects', own.id, { telegram: { tokenEnv: 'OWN_BOT', chatId: '42' } });
    const bots = new ProjectBots(c.team, 'http://aya.test', t.api, (n) => ({ OWN_BOT: 'tok' } as Record<string, string>)[n]);
    const general = new OwnerNotifier(c.team, { send: async (x) => { common.push(x); } }, 'http://aya.test', 10, { only: (id) => !bots.hasBot(id) });
    bots.sync();
    expect(bots.hasBot(own.id)).toBe(true); expect(bots.hasBot(work.id)).toBe(false);
    const rita = c.team.agents(own.id).find((a) => a.alias === 'Рита')!;

    t.queue.push({ updateId: 7, chatId: '42', text: 'Напомни про врача в пятницу' }, { updateId: 8, chatId: '999', text: 'я чужой' }, { updateId: 9, chatId: '42', text: null }, { updateId: 10, chatId: '42', text: null, voice: { seconds: 7, at: '2026-12-06T08:00:00.000Z' } });
    await tick();
    const notes = c.team.db.all<{ agentId: string; reason: string; payload: { text: string; via?: string } }>('wakeups', "reason = 'owner_note'");
    expect(notes).toHaveLength(2);
    expect(notes[0]).toMatchObject({ agentId: rita.id, payload: { text: 'Напомни про врача в пятницу', via: 'telegram' } });
    // a voice message: the head agent is told where to find it, to hear it with the tools it has
    expect(notes[1]!.payload.text).toContain('Голосовое сообщение владельца, 7 с, отправлено 2026-12-06T08:00:00.000Z, в его чате с ботом @own_bot');
    expect(t.sent.map((s) => s.text)).toContain('Пока понимаю только текст и голосовые: напиши, пожалуйста, словами.');
    expect(t.sent.map((s) => s.text)).toContain('Рита: ход: owner_note');   // the fake turn's answer came back to the chat
    expect(t.sent.every((s) => s.token === 'tok' && s.chat === '42')).toBe(true);
    expect(c.team.db.setting(`bot.offset.${own.id}`)).toBe('11');   // read updates are not read again

    // the answer and a report come whole to the project's chat, not to the common one
    const sentBefore = t.sent.length;
    const long = `Поставила напоминание. ${'x'.repeat(5000)}`;
    c.team.db.insert('agent_runs', { id: 'r_1', agentId: rita.id, wakeupId: 'w', sessionId: null, status: 'done', costUsd: 0, turns: 1, summary: long, error: null, startedAt: '2026-01-01', endedAt: '2026-01-01' });
    c.team.emit({ type: 'assignment.answered', projectId: own.id, actor: { kind: 'agent', id: rita.id }, summary: 'кратко', payload: { runId: 'r_1' } });
    c.team.emit({ type: 'agent.report', projectId: own.id, actor: { kind: 'agent', id: rita.id }, summary: 'Рита: отчёт', payload: { text: 'Врач перенёс приём.' } });
    c.team.emit({ type: 'agent.report', projectId: work.id, actor: { kind: 'agent', id: c.team.pm(work.id)!.id }, summary: 'Майя: рабочее', payload: { text: 'рабочее' } });
    await tick(80); await general.flush();
    const mine = t.sent.slice(sentBefore).map((s) => s.text);
    expect(mine.join('')).toBe(`Рита: ${long}Рита: Врач перенёс приём.`);
    expect(mine.every((m) => m.length <= 3800)).toBe(true);
    expect(mine.join('')).not.toContain('рабочее');
    expect(common.join('\n')).toContain('рабочее'); expect(common.join('\n')).not.toContain('Врач');

    // taken off: the bot stops and the project's news go to the common chat again
    c.team.db.update('projects', own.id, { telegram: null }); bots.sync();
    expect(bots.hasBot(own.id)).toBe(false);
    const before = t.sent.length;
    c.team.emit({ type: 'agent.report', projectId: own.id, actor: { kind: 'agent', id: rita.id }, summary: 'Рита: снова', payload: { text: 'снова' } });
    await tick(40); await general.flush();
    expect(t.sent.length).toBe(before); expect(common.join('\n')).toContain('Рита: снова');
    bots.stop(); general.close();
  });

  it('does not start without its token in the environment', () => {
    const c = makeTeam(); const t = fakeApi();
    const p = createProject(c.team, { name: 'Своё', goal: 'x', executor: 'fake', start: false });
    c.team.db.update('projects', p.id, { telegram: { tokenEnv: 'MISSING_BOT', chatId: '42' } });
    const bots = new ProjectBots(c.team, 'http://aya.test', t.api, () => undefined);
    bots.sync();
    expect(bots.hasBot(p.id)).toBe(false); expect(t.offsets).toHaveLength(0);
  });
});
