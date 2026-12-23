import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeTeam } from './fakes.js';
import { StubSession, stubHand } from './hand-stub.js';
import { callTool, TOOLS } from '../src/tools.js';
import { createPersona, createProject } from '../src/seed.js';
import type { Reader } from '../src/connector.js';
import type { GuardCheckRow } from '../src/guard/hook.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const CHAN = 'C0TEAMCHAN1'; const THREAD_TS = '1796133144.738129';

/** The connector's Slack as the gateway sees it in tests: records what it sends and reads. */
class FakeSlackChannel {
  name = 'slack';
  sent: { to: string; text: string; threadId: string | null }[] = [];
  files: { threadId: string; text: string; file: string }[] = [];
  reactions: { conversation: string; ts: string; emoji: string }[] = [];
  async send(msg: { to: string; text: string; threadId: string | null }) { this.sent.push(msg); return { externalId: '1796133200.000100', threadId: msg.threadId ?? `D0IVAN0001:1796133200.000100` }; }
  async sendFile(msg: { threadId: string; text: string; file: string }) { this.files.push(msg); return { externalId: '1796133300.000100' }; }
  async react(conversation: string, ts: string, emoji: string) { this.reactions.push({ conversation, ts, emoji }); }
  async replies(threads: { threadId: string; after: string }[]) { return threads.map((t) => ({ threadId: t.threadId, ts: t.threadId.split(':')[1]!, author: 'Владелец', text: 'тема треда' })); }
}

function setup(mode: 'table' | 'current') {
  const c = makeTeam(); c.runner.scripts = {};
  c.db.setSetting('guard', mode);
  const p = createProject(c.team, { name: 'Демо', goal: 'цель', executor: 'fake', start: false });
  c.db.update('projects', p.id, { writeChannels: CHAN, signature: 'none' });
  const dev = c.team.agentsByRole(p.id, 'developer')[0]!;
  const slack = new FakeSlackChannel(); c.team.gateway.channels.set('slack', slack);
  const ivan = createPersona(c.team, { name: 'Иван Тестов', channel: 'slack', address: 'U0IVAN0001' });
  c.team.gateway.setContact(dev.id, ivan.id, 'approved');
  let lastComment = '';
  const h = stubHand(c.team, () => {
    const s = new StubSession();
    s.answers.slack_send_message = (a) => ({ content: [{ type: 'text', text: JSON.stringify({ ok: true, channel: String(a.channel_id).startsWith('U') ? 'D0IVAN0001' : a.channel_id, ts: '1796133500.000100' }) }] });
    s.answers.slack_get_file_upload_url = () => ({ content: [{ type: 'text', text: JSON.stringify({ upload_url: 'https://files.slack.com/upload/v1/ABC123', file_id: 'F0FILE00001' }) }] });
    s.answers.slack_complete_file_upload = (a) => { lastComment = String(a.initial_comment); return { content: [{ type: 'text', text: '{"ok":true}' }] }; };
    s.answers.slack_read_thread = (a) => ({ content: [{ type: 'text', text: `=== THREAD PARENT MESSAGE ===\nFrom: Владелец (U0OWNER01)\nMessage TS: ${a.message_ts}\n> тема треда\n--- Reply 1 of 1 ---\nFrom: Владелец (U0OWNER01)\nMessage TS: 9999999999.000100\n> ${lastComment}` }] });
    return s;
  });
  const uploads: { url: string; size: number; type: string }[] = [];
  c.team.gateway.upload = async (url, bytes, type) => { uploads.push({ url, size: bytes.length, type }); };
  const tool = async (name: string, args: Record<string, unknown>) => {
    const r = await callTool(TOOLS.find((t) => t.name === name)!, { team: c.team, agent: dev }, args);
    let out: any = r.text; try { out = JSON.parse(r.text); } catch { /* text */ }
    return { ...r, out };
  };
  const rows = () => c.db.all<GuardCheckRow>('guard_checks', "source = 'hand' AND agent_id <> 'hand' ORDER BY at, rowid");
  return { ...c, p, dev, slack, ivan, ...h, uploads, tool, rows };
}

const pendingId = (s: ReturnType<typeof setup>, kind: string) => s.db.one<{ id: string }>('messages', "kind = ? AND status = 'pending_approval' ORDER BY created_at DESC", kind)!.id;

describe('texts to people', () => {
  for (const mode of ['table', 'current'] as const) {
    it(`go to the owner's approval first (${mode})`, async () => {
      const s = setup(mode);
      await s.tool('message_send', { persona: 'Иван Тестов', text: 'Когда релиз?', kind: 'question' });
      await s.tool('slack_react', { channel_id: CHAN, ts: THREAD_TS, emoji: 'eyes' });
      const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'aya-hand-')), 'отчёт.txt'); dirs.push(path.dirname(file)); fs.writeFileSync(file, 'данные отчёта');
      await s.tool('thread_reply', { channel_id: CHAN, thread_ts: THREAD_TS, text: 'Отчёт во вложении', attachment: file });
      const waiting = s.db.all<{ kind: string }>('messages', "status = 'pending_approval' AND direction = 'out'").map((m) => m.kind).sort();
      expect(waiting).toEqual(['question', 'reaction', 'thread_reply']);
      // nothing left before the owner's yes: neither through the connector nor through the hand
      expect(s.slack.sent.length + s.slack.files.length + s.slack.reactions.length).toBe(0);
      expect(s.sessions).toHaveLength(0);
    });
  }

  it('after approval in table mode the hand sends them with exact parameters, each call logged', async () => {
    const s = setup('table');
    await s.tool('message_send', { persona: 'Иван Тестов', text: 'Когда релиз?', kind: 'question' });
    const q = await s.team.gateway.approve(pendingId(s, 'question'));
    expect(q).toMatchObject({ status: 'sent', externalId: '1796133500.000100', threadId: 'D0IVAN0001:1796133500.000100' });
    expect(s.session().work()).toEqual([{ tool: 'mcp__claude_ai_Slack__slack_send_message', args: { channel_id: 'U0IVAN0001', message: 'Когда релиз?' } }]);

    await s.tool('slack_react', { channel_id: CHAN, ts: THREAD_TS, emoji: 'eyes' });
    await s.team.gateway.approve(pendingId(s, 'reaction'));
    expect(s.session().work().at(-1)).toEqual({ tool: 'mcp__claude_ai_Slack__slack_add_reaction', args: { channel_id: CHAN, message_ts: THREAD_TS, emoji: 'eyes' } });

    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'aya-hand-')), 'отчёт.txt'); dirs.push(path.dirname(file)); fs.writeFileSync(file, 'данные отчёта');
    await s.tool('thread_reply', { channel_id: CHAN, thread_ts: THREAD_TS, text: 'Отчёт во вложении', attachment: file });
    const tr = await s.team.gateway.approve(pendingId(s, 'thread_reply'));
    expect(tr).toMatchObject({ status: 'sent', externalId: '9999999999.000100' });
    const work = s.session().work().slice(2);
    expect(work.map((c) => c.tool.replace('mcp__claude_ai_Slack__', ''))).toEqual(['slack_get_file_upload_url', 'slack_complete_file_upload', 'slack_read_thread']);
    expect(work[0]!.args).toEqual({ filename: 'отчёт.txt', content_length: Buffer.byteLength('данные отчёта') });
    expect(work[1]!.args).toEqual({ file_id: 'F0FILE00001', channel_id: CHAN, thread_ts: THREAD_TS, initial_comment: 'Отчёт во вложении' });
    expect(s.uploads).toEqual([{ url: 'https://files.slack.com/upload/v1/ABC123', size: Buffer.byteLength('данные отчёта'), type: 'text/plain' }]);
    // the connector's channel sent nothing
    expect(s.slack.sent.length + s.slack.files.length + s.slack.reactions.length).toBe(0);
    // texts to people are logged as the owner's approval: ext.send, level 1, ask_owner, with the message id
    const sends = s.rows().filter((r) => r.tool !== 'slack_read_thread');
    expect(sends).toHaveLength(4);
    expect(sends.every((r) => r.class === 'ext.send' && r.level === 1 && r.decision === 'ask_owner' && r.outcome === 'ok' && r.requestId && r.reviewedBy === 'owner' && r.agentId === s.dev.id)).toBe(true);
    expect(s.rows().find((r) => r.tool === 'slack_read_thread')).toMatchObject({ class: 'ext.read', decision: 'run' });
  });

  it('after approval in current mode the connector sends them, and the hand is not touched', async () => {
    const s = setup('current');
    await s.tool('message_send', { persona: 'Иван Тестов', text: 'Когда релиз?', kind: 'question' });
    await s.team.gateway.approve(pendingId(s, 'question'));
    await s.tool('slack_react', { channel_id: CHAN, ts: THREAD_TS, emoji: 'eyes' });
    await s.team.gateway.approve(pendingId(s, 'reaction'));
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'aya-hand-')), 'отчёт.txt'); dirs.push(path.dirname(file)); fs.writeFileSync(file, 'данные отчёта');
    await s.tool('thread_reply', { channel_id: CHAN, thread_ts: THREAD_TS, text: 'Отчёт во вложении', attachment: file });
    await s.team.gateway.approve(pendingId(s, 'thread_reply'));
    expect(s.slack.sent).toEqual([{ to: 'U0IVAN0001', text: 'Когда релиз?', threadId: null }]);
    expect(s.slack.reactions).toEqual([{ conversation: CHAN, ts: THREAD_TS, emoji: 'eyes' }]);
    expect(s.slack.files).toHaveLength(1);
    expect(s.sessions).toHaveLength(0);
    expect(s.rows()).toHaveLength(0);
  });

  it('in table mode with the hand off an approved text stays waiting, with the reason told', async () => {
    const s = setup('table');
    s.team.hand = null;
    const off = stubHand(s.team, () => { const x = new StubSession(); x.caps = []; return x; });
    await s.tool('message_send', { persona: 'Иван Тестов', text: 'Когда релиз?', kind: 'question' });
    const id = pendingId(s, 'question');
    await expect(s.team.gateway.approve(id)).rejects.toThrow(/рука выключена/);
    expect(s.team.gateway.message(id).status).toBe('pending_approval');
    expect(s.db.all<{ summary: string }>('events', "type = 'gateway.error'").at(-1)!.summary).toMatch(/Одобренное сообщение не ушло: рука выключена/);
    expect(s.slack.sent).toHaveLength(0);
    expect(off.sessions[0]!.calls).toHaveLength(0);
  });
});

describe('outside_read in table mode', () => {
  it('goes through the hand: one read tool with its parameters, logged as ext.read', async () => {
    const s = setup('table');
    const r = await s.tool('outside_read', { request: 'тред про релиз', reason: 'узнать дату', tool: 'slack_read_thread', params: { channel_id: CHAN, message_ts: THREAD_TS } });
    expect(r.isError).toBe(false);
    expect(r.out).toContain('<внешние_данные источник="Slack">');
    expect(r.out).toContain('### slack_read_thread');
    expect(r.out).toContain('тема треда');
    expect(s.session().work()).toEqual([{ tool: 'mcp__claude_ai_Slack__slack_read_thread', args: { channel_id: CHAN, message_ts: THREAD_TS } }]);
    expect(s.rows()).toEqual([expect.objectContaining({ class: 'ext.read', decision: 'run', outcome: 'ok', tool: 'slack_read_thread', agentId: s.dev.id })]);
  });

  it('is refused without tool, with a tool that is not a read, and while the hand is off', async () => {
    const s = setup('table');
    const a = await s.tool('outside_read', { request: 'тред про релиз', reason: 'узнать дату' });
    expect(a.isError).toBe(true);
    expect(a.text).toContain('в режиме table укажи tool и params');
    const b = await s.tool('outside_read', { request: 'написать', reason: 'проверить', tool: 'slack_send_message', params: {} });
    expect(b.isError).toBe(true);
    expect(b.text).toContain('не инструмент чтения Slack');
    s.team.hand = null; stubHand(s.team, () => { const x = new StubSession(); x.caps = []; return x; });
    await s.team.hand!.servers().catch(() => {});
    const c = await s.tool('outside_read', { request: 'тред', reason: 'узнать', tool: 'slack_read_thread', params: {} });
    expect(c.isError).toBe(true);
    expect(c.text).toContain('рука выключена');
  });

  it('in current mode it reads through the connector reader, tool and params aside', async () => {
    const s = setup('current');
    const asked: string[] = [];
    s.team.gateway.reader = { read: async (request) => { asked.push(request); return { calls: [{ tool: 'slack_read_thread', input: {}, output: 'из коннектора', isError: false }], text: 'из коннектора' }; } } satisfies Reader;
    const r = await s.tool('outside_read', { request: 'тред про релиз', reason: 'узнать дату', tool: 'slack_read_thread', params: { channel_id: CHAN } });
    expect(r.out).toContain('из коннектора');
    expect(asked).toEqual(['тред про релиз']);
    expect(s.sessions).toHaveLength(0);
  });
});

describe('table: lifted approval rules do not let texts to people past the owner (test phase)', () => {
  it('slack_react and thread_reply stay pending with their rules lifted; the hand is not called', async () => {
    const s = setup('table');
    s.team.gateway.setApprovalRule('reaction', '*', false);
    s.team.gateway.setApprovalRule('thread_reply', '*', false);
    await s.tool('slack_react', { channel_id: CHAN, ts: THREAD_TS, emoji: 'eyes' });
    await s.tool('thread_reply', { channel_id: CHAN, thread_ts: THREAD_TS, text: 'Готово' });
    const st = s.db.all<{ kind: string; status: string }>('messages', "kind IN ('reaction','thread_reply')").map((m) => `${m.kind}:${m.status}`).sort();
    expect(st).toEqual(['reaction:pending_approval', 'thread_reply:pending_approval']);
    expect(s.session()?.work() ?? []).toHaveLength(0);
    expect(s.rows().filter((r) => r.tool === 'slack_add_reaction' || r.tool === 'slack_send_message')).toHaveLength(0);
    // after the owner's yes the hand reacts and the row is his approval
    await s.team.gateway.approve(pendingId(s, 'reaction'));
    expect(s.rows().filter((r) => r.tool === 'slack_add_reaction')).toEqual([expect.objectContaining({ decision: 'ask_owner', reviewedBy: 'owner' })]);
  });
});
