import fs from 'node:fs';
import path from 'node:path';
import { MIME, parseThread, parseUploadTicket, pickSentFile, SERVER, SLACK_ID, splitThread, threadKey, type SendResult } from './connector.js';
import type { Channel } from './gateway.js';
import type { GuardMode } from './guard/hook.js';
import type { Level } from './guard/table.js';
import type { Hand, HandLog } from './hand.js';

/** Who an approved text is from, for the log rows of its calls. */
export interface HandSlackLog {
  agentId: string; role: string; projectId: string; taskId: string | null; mode: GuardMode;
  /** The gateway message the text is. */
  requestId: string;
  /** The owner approved it just now: only then is the row written as looked at by him. */
  approved: boolean;
  /** The level the table gives `ext.read` to this role, for the read back of a shared file. */
  readLevel: Level;
}

/**
 * The gateway's approved Slack texts in `table` mode: each one exact `mcp_call` through the hand, no model. A text to
 * people is logged as the owner's approval of it (class `ext.send`, level 1, `ask_owner`), with the message's id.
 * The watchers' reads stay on the connector session.
 */
export class HandSlackChannel implements Channel {
  name = 'slack';
  constructor(private hand: Hand, private log: HandSlackLog, private opts: { upload?: (url: string, bytes: Buffer, type: string) => Promise<void> } = {}) {}

  private sendLog(why: string): HandLog {
    const l = this.log;
    // a text the owner approved is his ask; one that left without him (an assembly without the guard's rule) is not claimed as his
    return { agentId: l.agentId, role: l.role, projectId: l.projectId, taskId: l.taskId, mode: l.mode, klass: 'ext.send', level: 1, decision: l.approved ? 'ask_owner' : 'run', why: l.approved ? why : `${why}: ушло без одобрения владельца`, requestId: l.requestId, approved: l.approved };
  }

  /** One call that must work: a tool's own failure is an error here, the text is not sent. */
  private async must(tool: string, params: Record<string, unknown>, why: string): Promise<string> {
    const r = await this.hand.call(SERVER, tool, params, this.sendLog(why));
    if (r.isError) throw new Error(`Slack ответил ошибкой: ${r.output.slice(0, 300)}`);
    return r.output;
  }

  async send(msg: { to: string; text: string; threadId: string | null; replyTo?: string }): Promise<SendResult> {
    if (msg.replyTo) throw new Error('в Slack ответ на сообщение идёт в его тред, не через replyTo');
    if (!SLACK_ID.test(msg.to)) throw new Error(`адрес «${msg.to}» не похож на идентификатор Slack (U…, C…, D…): укажи его в карточке персоны`);
    const thread = msg.threadId ? splitThread(msg.threadId) : null;
    if (msg.threadId && !thread) throw new Error(`тред «${msg.threadId}» не из Slack`);
    const to = thread?.conversation ?? msg.to; const threadTs = thread?.ts ?? null;
    const out = await this.must('slack_send_message', { channel_id: to, message: msg.text, ...(threadTs ? { thread_ts: threadTs } : {}) }, 'одобренный владельцем текст');
    const ts = /"(?:ts|message_ts)"\s*:\s*"(\d+\.\d+)"/.exec(out)?.[1] ?? /\/p(\d{10})(\d{6})\b/.exec(out)?.slice(1).join('.') ?? null;
    if (!ts) throw new Error(`сообщение отправлено, но Slack не вернул его метку времени: ${out.slice(0, 200)}`);
    const conversation = thread?.conversation ?? /\/archives\/([CDG][A-Z0-9]+)\//.exec(out)?.[1] ?? /"?channel(?:_id)?"?\s*[:=]\s*"?([CDG][A-Z0-9]+)/i.exec(out)?.[1] ?? (/^[CDG]/.test(msg.to) ? msg.to : null);
    return { externalId: ts, threadId: msg.threadId ?? (conversation ? threadKey(conversation, ts) : ts) };
  }

  /** The file's bytes are posted by code to Slack's own upload address; the two tool calls go through the hand. */
  async sendFile(msg: { threadId: string; text: string; file: string }): Promise<{ externalId: string | null }> {
    const thread = splitThread(msg.threadId);
    if (!thread) throw new Error(`тред «${msg.threadId}» не из Slack или без разговора: файл туда не отправить`);
    const bytes = fs.readFileSync(msg.file);
    if (!bytes.length) throw new Error(`файл ${msg.file} пуст`);
    const filename = path.basename(msg.file);
    const got = await this.must('slack_get_file_upload_url', { filename, content_length: bytes.length }, 'адрес загрузки одобренного файла');
    const ticket = parseUploadTicket(got);
    if (!ticket) throw new Error(`Slack не вернул адрес загрузки и id файла: ${got.slice(0, 200)}`);
    const type = MIME[path.extname(filename).toLowerCase()] ?? 'application/octet-stream';
    await (this.opts.upload ?? postBytes)(ticket.url, bytes, type);
    const before = `${Math.floor(Date.now() / 1000) - 1}.000000`;
    await this.must('slack_complete_file_upload', { file_id: ticket.fileId, channel_id: thread.conversation, thread_ts: thread.ts, initial_comment: msg.text }, 'одобренный владельцем файл с текстом');
    // the file is shared: from here nothing throws, a failed read back gives a null id instead of a second file
    try {
      const l = this.log;
      const r = await this.hand.call(SERVER, 'slack_read_thread', { channel_id: thread.conversation, message_ts: thread.ts, oldest: before }, { agentId: l.agentId, role: l.role, projectId: l.projectId, taskId: l.taskId, mode: l.mode, klass: 'ext.read', level: l.readLevel, decision: 'run', why: 'метка отправленного файла', requestId: l.requestId });
      return { externalId: r.isError ? null : pickSentFile(parseThread(r.output), msg.text, before) };
    } catch { return { externalId: null }; }
  }

  async react(conversation: string, ts: string, emoji: string): Promise<void> {
    if (!/^[CDG][A-Z0-9]{6,}$/.test(conversation) || !/^\d+\.\d+$/.test(ts) || !/^[a-z0-9_+'-]+$/.test(emoji)) throw new Error('реакция: неверный канал, сообщение или имя эмодзи');
    await this.must('slack_add_reaction', { channel_id: conversation, message_ts: ts, emoji }, 'одобренная владельцем реакция');
  }
}

async function postBytes(url: string, bytes: Buffer, type: string) {
  const posted = await fetch(url, { method: 'POST', body: new Uint8Array(bytes), headers: { 'content-type': type }, signal: AbortSignal.timeout(120_000) });
  if (!posted.ok) throw new Error(`загрузка файла в Slack не удалась: HTTP ${posted.status}`);
}
