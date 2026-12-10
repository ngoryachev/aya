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
 *    ids of messages in it grow, so a later message has a larger id;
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

  async send(msg: { to: string; text: string; threadId: string | null }) {
    const r = await this.call<{ externalId?: unknown; threadId?: unknown }>({ op: 'send', to: msg.to, text: msg.text, threadId: msg.threadId });
    if (r.externalId == null || r.threadId == null) throw new Error(`${this.name}: команда не сообщила, что сообщение отправлено`);
    return { externalId: String(r.externalId), threadId: String(r.threadId) };
  }

  async replies(threads: { threadId: string; after: string }[]): Promise<Reply[]> {
    if (!threads.length) return [];
    const r = await this.call<{ items?: Reply[] }>({ op: 'replies', threads });
    return (r.items ?? []).map((x) => ({ threadId: String(x.threadId), ts: String(x.ts), author: String(x.author ?? ''), authorId: String(x.authorId ?? ''), text: String(x.text ?? ''), fromSender: !!x.fromSender }));
  }
}
