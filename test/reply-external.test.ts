import { beforeEach, describe, expect, it } from 'vitest';
import { makeTeam } from './fakes.js';
import { CommandChannel } from '../src/command-channel.js';
import { MockChannel } from '../src/gateway.js';
import { createPersona, createProject } from '../src/seed.js';
import type { Persona, Project } from '../src/types.js';

/** Edge cases of a Telegram reply to a message aya does not have; fictional data only. */
type Ctx = ReturnType<typeof makeTeam>;
let c: Ctx; let project: Project; let person: Persona;
let requests: any[]; let echo: (req: any) => unknown;

beforeEach(async () => {
  c = makeTeam();
  c.runner.scripts = {};
  project = createProject(c.team, { name: 'Демо', goal: 'Сделать сервис', repoPath: process.cwd(), executor: 'fake' });
  await c.runtime.settle();
  requests = []; echo = (req) => req.replyTo;
  c.team.gateway.channels.set('telegram', new CommandChannel('telegram', 'tg-fake', async (_cmd, input) => {
    const req = JSON.parse(input); requests.push(req);
    if (req.op === 'capabilities') return JSON.stringify({ replyTo: true });
    if (req.op === 'send') { const e = echo(req); return JSON.stringify({ externalId: 2000 + requests.length, threadId: 555, ...(e !== undefined ? { replyTo: e } : {}) }); }
    throw new Error(`tg-fake: unknown op ${req.op}`);
  }));
  person = createPersona(c.team, { name: 'Тестовый Человек', channel: 'telegram', address: '555' });
});

const pm = () => c.team.pm(project.id)!;
const errors = () => c.team.events({ projectId: project.id }).filter((x) => x.type === 'gateway.error');

describe('reply_to_external', () => {
  it('trims the id it is given and stores it as it goes out', async () => {
    c.team.gateway.setContact(pm().id, person.id, 'approved');
    const m = await c.team.gateway.submit({ agentId: pm().id, personaId: person.id, kind: 'question', text: 'Да.', replyToExternal: '  1001 ' });
    expect(m.replyToExternal).toBe('1001');
    await c.team.gateway.approve(m.id);
    expect(requests.find((r) => r.op === 'send')).toMatchObject({ replyTo: '1001' });
  });

  it('ignores an empty id: an ordinary message, no capabilities asked', async () => {
    c.team.gateway.setContact(pm().id, person.id, 'approved');
    for (const id of ['', '   ', null, undefined]) {
      const m = await c.team.gateway.submit({ agentId: pm().id, personaId: person.id, kind: 'question', text: 'Привет.', replyToExternal: id as any });
      expect(m.replyToExternal ?? null).toBeNull();
      await c.team.gateway.approve(m.id);
    }
    expect(requests.map((r) => r.op)).toEqual(['send', 'send', 'send', 'send']);
    expect(requests.every((r) => !('replyTo' in r))).toBe(true);
    expect(errors()).toEqual([]);
  });

  it('takes a numeric echo from the command as a confirmation', async () => {
    echo = (req) => Number(req.replyTo);
    c.team.gateway.setContact(pm().id, person.id, 'approved');
    const m = await c.team.gateway.submit({ agentId: pm().id, personaId: person.id, kind: 'question', text: 'Да.', replyToExternal: '1001' });
    expect((await c.team.gateway.approve(m.id)).status).toBe('sent');
    expect(errors()).toEqual([]);
  });

  it('warns when the command echoes another message than the one asked', async () => {
    echo = () => '999';
    c.team.gateway.setContact(pm().id, person.id, 'approved');
    const m = await c.team.gateway.submit({ agentId: pm().id, personaId: person.id, kind: 'question', text: 'Да.', replyToExternal: '1001' });
    expect((await c.team.gateway.approve(m.id)).status).toBe('sent');
    expect(errors()).toHaveLength(1);
    expect(errors()[0]!.summary).toContain('ответом на сообщение 1001');
  });

  it('keeps the reply through a contact that waits for the owner and an edited text', async () => {
    const m = await c.team.gateway.submit({ agentId: pm().id, personaId: person.id, kind: 'question', text: 'Да.', replyToExternal: '1001' });
    expect(m.status).toBe('pending_contact');
    c.team.gateway.setContact(pm().id, person.id, 'approved');
    await c.runtime.settle();
    expect(c.team.gateway.message(m.id)).toMatchObject({ status: 'pending_approval', replyToExternal: '1001' });
    expect(requests).toEqual([]);   // the owner's account: still waits for the owner
    await c.team.gateway.approve(m.id, { text: 'Да, в четверг.' });
    const send = requests.find((r) => r.op === 'send');
    expect(send.replyTo).toBe('1001');
    expect(send.text).toContain('Да, в четверг.');
    expect(c.team.gateway.message(m.id)).toMatchObject({ status: 'sent', replyToExternal: '1001' });
  });

  it('a blocked delivery can be approved again once the command learns replies', async () => {
    let capable = false;
    c.team.gateway.channels.set('telegram', new CommandChannel('telegram', 'tg-fake', async (_cmd, input) => {
      const req = JSON.parse(input); requests.push(req);
      if (req.op === 'capabilities') { if (!capable) throw new Error('tg-fake: unknown op capabilities'); return JSON.stringify({ replyTo: true }); }
      if (req.op === 'send') return JSON.stringify({ externalId: 3001, threadId: 555, replyTo: req.replyTo });
      throw new Error('unknown');
    }));
    c.team.gateway.setContact(pm().id, person.id, 'approved');
    const m = await c.team.gateway.submit({ agentId: pm().id, personaId: person.id, kind: 'question', text: 'Да.', replyToExternal: '1001' });
    await expect(c.team.gateway.approve(m.id)).rejects.toThrow(/не поддерживает ответ на сообщение/);
    expect(c.team.gateway.message(m.id).status).toBe('pending_approval');
    capable = true;
    expect((await c.team.gateway.approve(m.id)).status).toBe('sent');
    expect(requests.filter((r) => r.op === 'send')).toHaveLength(1);
  });

  it('the mock channel records and echoes the reply', async () => {
    const ch = new MockChannel();
    expect(await ch.send({ to: '555', text: 'Да', threadId: null, replyTo: '1001' })).toMatchObject({ replyTo: '1001' });
    expect(ch.sent[0]).toMatchObject({ replyTo: '1001' });
    expect('replyTo' in (await ch.send({ to: '555', text: 'Да', threadId: null }))).toBe(false);
  });
});
