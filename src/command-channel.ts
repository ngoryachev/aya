import { execFile } from 'node:child_process';
import type { Channel } from './gateway.js';

/** Runs the command with a JSON request on stdin and returns what it printed. */
export type CommandRunner = (command: string, input: string) => Promise<string>;

const runCommand: CommandRunner = (command, input) => new Promise((resolve, reject) => {
  const child = execFile(command, [], { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
    if (err) return reject(new Error(`${command}: ${(stderr || err.message).trim().slice(0, 500)}`));
    resolve(stdout);
  });
  child.stdin?.end(input);
});

interface Reply { threadId: string; ts: string; author: string; authorId: string; text: string; fromSender?: boolean }

/**
 * A channel whose sending and reading is done by an outside command, so the account and its keys stay out of aya:
 * a messenger account of the owner, say. The command gets one JSON request on stdin and prints one JSON answer:
 *  - `{"op":"send","to","text","threadId"}` → `{"externalId","threadId"}`: `threadId` names the conversation, and the
 *    ids of messages in it grow, so a later message has a larger id. With `"replyTo"` (the message_id of a message in
 *    the chat with `to`) the message goes out as a reply to that message, and the answer echoes it: `{"externalId",
 *    "threadId","replyTo"}`. When the reply is impossible (no such message, replies not supported) the command must
 *    exit with an error and send nothing, never send without the reply;
 *  - `{"op":"capabilities"}` → `{"replyTo":true}` when the command can send replies. aya asks it once before the first
 *    send with `replyTo` and sends none if the answer lacks the flag or the command fails on the op;
 *  - `{"op":"replies","threads":[{"threadId","after"}]}` → `{"items":[{"threadId","ts","author","authorId","text","fromSender"}]}`:
 *    messages after the message `after`, oldest first; `fromSender` marks those the account itself wrote.
 * It writes as the owner's own account, so every message waits for the owner's approval whatever the rules say.
 */
export class CommandChannel implements Channel {
  readonly asOwner = true;
  constructor(public name: string, private command: string, private run: CommandRunner = runCommand) {}

  private async call<T>(request: object): Promise<T> {
    const out = await this.run(this.command, JSON.stringify(request));
    try { return JSON.parse(out) as T; } catch { throw new Error(`${this.name}: команда ответила не JSON: ${out.trim().slice(0, 200)}`); }
  }

  /** Whether the command said it sends replies: asked once, and kept only when it said yes. */
  private canReply = false;
  private async ensureReply() {
    if (this.canReply) return;
    let r: { replyTo?: unknown } | null = null;
    try { r = await this.call<{ replyTo?: unknown }>({ op: 'capabilities' }); } catch { r = null; }
    if (r?.replyTo !== true) throw new Error(`${this.name}: команда Telegram не поддерживает ответ на сообщение (replyTo), сообщение не отправлено`);
    this.canReply = true;
  }

  async send(msg: { to: string; text: string; threadId: string | null; replyTo?: string }) {
    if (msg.replyTo) await this.ensureReply();
    const r = await this.call<{ externalId?: unknown; threadId?: unknown; replyTo?: unknown }>({ op: 'send', to: msg.to, text: msg.text, threadId: msg.threadId, ...(msg.replyTo ? { replyTo: msg.replyTo } : {}) });
    if (r.externalId == null || r.threadId == null) throw new Error(`${this.name}: команда не сообщила, что сообщение отправлено`);
    return { externalId: String(r.externalId), threadId: String(r.threadId), ...(r.replyTo != null ? { replyTo: String(r.replyTo) } : {}) };
  }

  async replies(threads: { threadId: string; after: string }[]): Promise<Reply[]> {
    if (!threads.length) return [];
    const r = await this.call<{ items?: Reply[] }>({ op: 'replies', threads });
    return (r.items ?? []).map((x) => ({ threadId: String(x.threadId), ts: String(x.ts), author: String(x.author ?? ''), authorId: String(x.authorId ?? ''), text: String(x.text ?? ''), fromSender: !!x.fromSender }));
  }
}
