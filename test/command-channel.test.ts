import { describe, expect, it } from 'vitest';
import { CommandChannel } from '../src/command-channel.js';

/** A command that answers each op as told and records what it was asked; an op it has no answer for fails as an unknown one. */
function fake(answers: Record<string, (req: any) => unknown>) {
  const requests: any[] = [];
  const channel = new CommandChannel('telegram', 'tg-fake', async (_cmd, input) => {
    const req = JSON.parse(input); requests.push(req);
    const a = answers[req.op];
    if (!a) throw new Error(`tg-fake: unknown op ${req.op}`);
    return JSON.stringify(a(req));
  });
  return { channel, requests };
}

describe('command channel', () => {
  it('asks once whether the command can reply, then sends the reply and returns the echo', async () => {
    const { channel, requests } = fake({ capabilities: () => ({ replyTo: true }), send: (r) => ({ externalId: 1002, threadId: 555, replyTo: r.replyTo }) });
    expect(await channel.send({ to: '555', text: 'Да, подходит.', threadId: '555', replyTo: '1001' })).toEqual({ externalId: '1002', threadId: '555', replyTo: '1001' });
    expect(requests).toEqual([{ op: 'capabilities' }, { op: 'send', to: '555', text: 'Да, подходит.', threadId: '555', replyTo: '1001' }]);
    await channel.send({ to: '555', text: 'И ещё.', threadId: '555', replyTo: '1003' });
    expect(requests.map((r) => r.op)).toEqual(['capabilities', 'send', 'send']);   // the answer is kept
  });

  it('sends a plain message without asking anything and without replyTo', async () => {
    const { channel, requests } = fake({ send: () => ({ externalId: 1002, threadId: 555 }) });
    expect(await channel.send({ to: '555', text: 'Привет', threadId: null })).toEqual({ externalId: '1002', threadId: '555' });
    expect(requests).toEqual([{ op: 'send', to: '555', text: 'Привет', threadId: null }]);
  });

  it('sends nothing when the command does not know capabilities, and asks again next time', async () => {
    const { channel, requests } = fake({ send: () => ({ externalId: 1002, threadId: 555 }) });
    await expect(channel.send({ to: '555', text: 'Да', threadId: '555', replyTo: '1001' })).rejects.toThrow('telegram: команда Telegram не поддерживает ответ на сообщение (replyTo), сообщение не отправлено');
    expect(requests).toEqual([{ op: 'capabilities' }]);
    await expect(channel.send({ to: '555', text: 'Да', threadId: '555', replyTo: '1001' })).rejects.toThrow(/не поддерживает ответ на сообщение/);
    expect(requests).toEqual([{ op: 'capabilities' }, { op: 'capabilities' }]);   // a failure is not kept
  });

  it('sends nothing when the command says it cannot reply', async () => {
    for (const caps of [{}, { replyTo: false }, { replyTo: 'yes' }]) {
      const { channel, requests } = fake({ capabilities: () => caps, send: () => ({ externalId: 1002, threadId: 555 }) });
      await expect(channel.send({ to: '555', text: 'Да', threadId: '555', replyTo: '1001' })).rejects.toThrow(/не поддерживает ответ на сообщение/);
      expect(requests.map((r) => r.op)).toEqual(['capabilities']);
    }
  });

  it('returns no echo when the command gave none', async () => {
    const { channel } = fake({ capabilities: () => ({ replyTo: true }), send: () => ({ externalId: 1002, threadId: 555 }) });
    expect(await channel.send({ to: '555', text: 'Да', threadId: '555', replyTo: '1001' })).toEqual({ externalId: '1002', threadId: '555' });
  });

  it('shares a file with its caption once the command says it can', async () => {
    const { channel, requests } = fake({ capabilities: () => ({ replyTo: true, files: true }), sendFile: () => ({ externalId: 1005 }) });
    expect(await channel.sendFile({ threadId: '555', text: 'Вот архив', file: '/tmp/a.zip' })).toEqual({ externalId: '1005' });
    expect(requests).toEqual([{ op: 'capabilities' }, { op: 'sendFile', threadId: '555', text: 'Вот архив', file: '/tmp/a.zip' }]);
    await channel.sendFile({ threadId: '555', text: 'Ещё', file: '/tmp/b.zip' });
    expect(requests.map((r) => r.op)).toEqual(['capabilities', 'sendFile', 'sendFile']);
  });

  it('shares no file when the command cannot send files', async () => {
    for (const answers of [{ capabilities: () => ({ replyTo: true }) }, {}]) {
      const { channel, requests } = fake({ ...answers, sendFile: () => ({ externalId: 1005 }) });
      await expect(channel.sendFile({ threadId: '555', text: 'Вот', file: '/tmp/a.zip' })).rejects.toThrow('telegram: команда Telegram не умеет отправлять файлы, сообщение не отправлено');
      expect(requests.map((r) => r.op)).toEqual(['capabilities']);
    }
  });

  it('returns a null id when the command did not say which message it sent', async () => {
    const { channel } = fake({ capabilities: () => ({ files: true }), sendFile: () => ({}) });
    expect(await channel.sendFile({ threadId: '555', text: 'Вот', file: '/tmp/a.zip' })).toEqual({ externalId: null });
  });
});
