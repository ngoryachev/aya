import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PREVIEW, newId, now } from './db.js';
import type { Agent, Contact, Decision, Message, MessageKind, Persona, Project, StyleLesson, TrackerIssue } from './types.js';
import { OWNER, SYSTEM, TeamError, type Team } from './team.js';
import { MAX_READ_CHARS, READ, SERVER, SLACK, type Reader, type WatchRead, type WatchReadResult } from './connector.js';
import { guardMode } from './guard/hook.js';
import { callHash, decide, noGrants } from './guard/decide.js';
import { maskValues } from './guard/mask.js';
import type { ClassId } from './guard/axes.js';
import { HandOff, wrapExternal } from './hand.js';
import { HandSlackChannel } from './hand-slack.js';

/** The Slack read tools an agent may name in `outside_read` in `table` mode, by their short names. */
export const READ_TOOLS = READ.map((t) => t.slice(SLACK.length));

/** A way to reach people. Real adapters (Slack, mail) implement this; the mock one only records. */
export interface Channel {
  name: string;
  /**
   * Sends a message. With `replyTo` (a message of the channel, by its own id) the message goes out as an answer to it,
   * and the channel echoes `replyTo` back in the result; a channel that cannot answer it throws instead of sending.
   */
  send(msg: { to: string; text: string; threadId: string | null; replyTo?: string }): Promise<{ externalId: string; threadId: string; replyTo?: string }>;
  /** What people wrote in these threads after the given message ids. A channel without it has no way to hear answers by itself. */
  replies?(threads: { threadId: string; after: string }[]): Promise<{ threadId: string; ts: string; author: string; authorId?: string; text: string; fromSender?: boolean }[]>;
  /** Messages written after `after` (unix seconds) in threads and direct conversations the account's owner takes part in, oldest first, and who the owner is. */
  /** `full`: the page holds as many messages as a page can, and more may follow its newest one. */
  ownerConversations?(after: string, self: string | null): Promise<{ self: string | null; items: OwnerMessage[]; full?: boolean }>;
  /** New messages of channels or threads after the given moments, for the watchers: one result per read. */
  history?(reads: WatchRead[]): Promise<WatchReadResult[]>;
  /** Puts a reaction on a message of a conversation. */
  react?(conversation: string, ts: string, emoji: string): Promise<void>;
  /** Whether the conversation already has a message with this phrase. */
  mentions?(conversation: string, phrase: string): Promise<boolean>;
  /** Writes as the owner's own personal account: every message waits for his approval, whatever the rules say. */
  asOwner?: boolean;
  /**
   * Shares a file in an existing thread with this text as the message that goes with it: one item, not two. Returns
   * the id of the posted message, or null when the channel could not learn it (then answers in the thread are not
   * heard by themselves). Once the file is shared it does not throw, so a retry cannot post it twice.
   */
  sendFile?(msg: { threadId: string; text: string; file: string }): Promise<{ externalId: string | null }>;
}

/** A message someone wrote to the owner: in a thread he took part in or in his direct conversation. */
export interface OwnerMessage { conversation: string; where: string; ts: string; threadTs: string | null; author: string; authorId: string; text: string; link: string | null }

/** Hours when the owner's Slack is watched, local time of the service: `HH:MM-HH:MM`, 24:00 for midnight. */
const OWNER_WATCH_HOURS = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/;
export function inWatchHours(hours: string, at: Date): boolean {
  const m = OWNER_WATCH_HOURS.exec(hours); if (!m) return true;
  const t = at.getHours() * 60 + at.getMinutes(); const from = Number(m[1]) * 60 + Number(m[2]); const to = Number(m[3]) * 60 + Number(m[4]);
  return from <= to ? t >= from && t < to : t >= from || t < to;
}

/** A pull request as the code host shows it. */
export interface PullInfo { author: string; open: boolean; draft: boolean; createdAt: string; title: string }

/** A review of a pull request by one person, as the code host shows it. */
export interface Review { state: 'approved' | 'changes_requested' | 'commented'; url: string; comments: number; /** Whether the pull request still waits for anything: not merged and not closed. */ open: boolean }

const run = promisify(execFile);
const MSG_DONE: Partial<Record<Message['status'], string>> = { sent: 'отправлено', rejected: 'отклонено или снято', blocked: 'остановлено политикой', received: 'входящее' };
const PR_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)$/;

export class MockChannel implements Channel {
  sent: { to: string; text: string; threadId: string; externalId: string; attachment?: string; replyTo?: string }[] = [];
  constructor(public name = 'mock') {}
  async send(msg: { to: string; text: string; threadId: string | null; replyTo?: string }) {
    const externalId = newId('x'); const threadId = msg.threadId ?? newId('th');
    this.sent.push({ to: msg.to, text: msg.text, threadId, externalId, ...(msg.replyTo ? { replyTo: msg.replyTo } : {}) });
    return { externalId, threadId, ...(msg.replyTo ? { replyTo: msg.replyTo } : {}) };
  }
  async sendFile(msg: { threadId: string; text: string; file: string }) {
    const externalId = newId('x');
    this.sent.push({ to: msg.threadId, text: msg.text, threadId: msg.threadId, externalId, attachment: msg.file });
    return { externalId };
  }
}

/** The company tracker as the team sees it. The mock one lives in the local database. */
export interface Tracker {
  get(key: string): Promise<TrackerIssue | null>;
  list(project?: string): Promise<TrackerIssue[]>;
  /** `attachment`: a file to attach to the issue, by its path. */
  update(key: string, patch: { status?: string; comment?: string; author?: string; attachment?: string }): Promise<TrackerIssue>;
  /** A new issue in a tracker project; returns it with the key the tracker gave it. */
  open(input: { project: string; type: string; title: string; description: string; labels: string[]; components?: string[] }): Promise<TrackerIssue>;
  /** What a new issue of this type needs in this project: fields the tracker requires and the components to pick from. Unknown type: an error with the known ones. */
  requirements?(project: string, type: string): Promise<{ required: string[]; components: string[] }>;
  /** Everything a JQL query finds, closed issues too: what a watcher compares between two looks. More than `max`: an error, not a cut list. */
  search?(jql: string, max?: number): Promise<TrackerHit[]>;
  /**
   * When the issue's active sprint ends (ISO timestamp, the earliest if it is in several), or null: no sprint field,
   * no active sprint. A tracker without sprints has no such method.
   */
  activeSprintEnd?(key: string): Promise<string | null>;
}
/** An issue as a search shows it to a watcher. */
export interface TrackerHit { key: string; title: string; status: string; updatedAt: string; comments: number }
/** What a file attached to a tracker issue or to a message may weigh. */
export const MAX_ATTACHMENT = 10 * 1024 * 1024;

/** A file an agent wants to send out: an absolute path to a regular file of at most MAX_ATTACHMENT. Returns it with its size. */
export function checkAttachment(file: string): { path: string; size: number } {
  if (!path.isAbsolute(file)) throw new TeamError('вложение: нужен абсолютный путь к файлу');
  const st = fs.statSync(file, { throwIfNoEntry: false });
  if (!st?.isFile()) throw new TeamError(`вложение: файла ${file} нет`);
  if (st.size > MAX_ATTACHMENT) throw new TeamError(`вложение: файл больше ${MAX_ATTACHMENT / 1024 / 1024} МБ`);
  return { path: file, size: st.size };
}
/** How a file is shown to the owner: its name and size, as he decides whether it may go out. */
export const attachmentLabel = (a: { path: string; size: number }) => `${path.basename(a.path)} (${Math.max(1, Math.round(a.size / 1024))} КБ)`;
/** A Slack thread a file can be shared in: the conversation (not a user) and the thread's first message. */
const SLACK_FILE_THREAD = /^[CDG][A-Z0-9]+:\d+\.\d+$/;

export class MockTracker implements Tracker {
  constructor(private team: Team) {}
  async get(key: string) { return this.team.db.get<TrackerIssue>('tracker_issues', key, 'key') ?? null; }
  async list(project?: string) { return project ? this.team.db.all<TrackerIssue>('tracker_issues', 'project = ? ORDER BY key', project) : this.team.db.all<TrackerIssue>('tracker_issues', '1=1 ORDER BY key'); }
  /** Understands `project = KEY` and `key in (A-1, B-2)`; any other query finds every issue. */
  async search(jql: string, max = 1000): Promise<TrackerHit[]> {
    const project = /\bproject\s*=\s*([A-Z][A-Z0-9]*)/i.exec(jql)?.[1];
    const keys = /\bkey\s+in\s*\(([^)]*)\)/i.exec(jql)?.[1]?.split(',').map((k) => k.trim().replace(/^["']|["']$/g, ''));
    const found = (await this.list(project)).filter((i) => !keys || keys.includes(i.key));
    if (found.length > max) throw new TeamError(`запрос находит больше ${max} задач: сузь его (jql или keys)`);
    return found.map((i) => ({ key: i.key, title: i.title, status: i.status, updatedAt: i.updatedAt, comments: i.comments.length }));
  }
  create(input: { key: string; project: string; title: string; description?: string; status?: string }): TrackerIssue {
    const i: TrackerIssue = { key: input.key, project: input.project, title: input.title, description: input.description ?? '', status: input.status ?? 'To Do', comments: [], createdAt: now(), updatedAt: now() };
    this.team.db.insert('tracker_issues', i);
    return i;
  }
  async open(input: { project: string; type: string; title: string; description: string; labels: string[]; components?: string[] }) {
    const n = Math.max(0, ...(await this.list(input.project)).map((i) => Number(i.key.split('-')[1]) || 0)) + 1;
    return this.create({ key: `${input.project}-${n}`, project: input.project, title: input.title, description: input.description });
  }
  async update(key: string, patch: { status?: string; comment?: string; author?: string; attachment?: string }) {
    const i = await this.get(key); if (!i) throw new TeamError(`задача ${key} не найдена в трекере`, 404);
    const attached = patch.attachment ? [{ at: now(), author: patch.author ?? 'team', text: `[вложение] ${path.basename(patch.attachment)}` }] : [];
    const comments = [...i.comments, ...(patch.comment ? [{ at: now(), author: patch.author ?? 'team', text: patch.comment }] : []), ...attached];
    this.team.db.update('tracker_issues', key, { status: patch.status ?? i.status, comments, updatedAt: now() }, 'key');
    return (await this.get(key))!;
  }
}

const SECRET_PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'приватный ключ'],
  [/\b(?:sk|pk|rk)[-_](?:live|test|proj|ant)?[-_]?[A-Za-z0-9_-]{20,}/, 'ключ API'],
  [/\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}/, 'токен GitHub'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, 'токен Slack'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'ключ AWS'],
  [/\b(?:password|passwd|пароль|secret|token|api[_-]?key)\b\s*[:=]\s*["']?[^\s"']{6,}/i, 'пароль или секрет в открытом виде'],
  [/\bBearer\s+[A-Za-z0-9._~+/-]{20,}/, 'токен авторизации'],
];

/**
 * Text that may go into the log or the console: an error of `gh` or of the tracker can carry a token, a password in a
 * link or a signed address. What looks like a secret by the gateway's own patterns is replaced, so are credentials in
 * URLs and secret-looking query parameters.
 */
export function maskSecrets(text: string): string {
  let out = text
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi, '$1***@')
    .replace(/([?&](?:access_token|token|key|api_key|apikey|sig|signature|password|secret|auth|code)=)[^&\s#]+/gi, '$1***');
  for (const [re] of SECRET_PATTERNS) out = out.replace(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`), '***');
  return out;
}

export interface SubmitInput {
  agentId: string; personaId: string; kind: MessageKind; text: string;
  decisionId?: string | null; taskId?: string | null;
  /** An earlier message of the conversation, sent or received: this one goes into the same thread. */
  replyTo?: string | null;
  /** A channel the owner opened for the team: the message goes there, mentioning the person, instead of a direct message. */
  channelId?: string | null;
  /** An absolute path to a file that goes out with the text. Only into a thread that already exists; always waits for the owner. */
  attachment?: string | null;
  /**
   * A Telegram message that is not in aya (an incoming one the team never got): this one goes out as a reply to it.
   * Its message_id in the owner's chat with the person, digits only. Only for a person in Telegram.
   */
  replyToExternal?: string | null;
}

/**
 * Which of a person's reviews speaks for them now, oldest first. An approval (or a request for changes) stands: a later
 * plain comment or an answer in a discussion does not take its place. New remarks left after it do, they are news.
 * `remarks` counts the comments that open a discussion, not the answers.
 */
export async function pickReview<R extends { id: number; state: string }>(mine: R[], remarks: (id: number) => Promise<number>): Promise<{ last: R; comments: number } | null> {
  for (const r of [...mine].reverse()) {
    const comments = await remarks(r.id);
    if (r.state !== 'COMMENTED' || comments > 0) return { last: r, comments };
  }
  const last = mine[mine.length - 1];
  return last ? { last, comments: 0 } : null;
}

/**
 * The only door between the agents and the outside world. Outgoing: contact approval → content policy → the owner's
 * approval (with edits that become style lessons) → the channel, under the agent's alias. Incoming: matched to the
 * thread and handed over as data, never as instructions. Reading the outside world goes through the same door: a
 * request, the approval rule of the `read` kind (lifted unless the owner switches it on), the reader, the log.
 */
export class Gateway {
  channels = new Map<string, Channel>();
  tracker: Tracker;
  /** Produces the AI stand-in's reply for a persona whose stand-in is switched on. Set by the runtime. */
  substitute: ((persona: Persona, text: string, decision: Decision) => Promise<string>) | null = null;
  /** Reads the outside world on the agents' behalf. Set where the service is assembled; without it reading is refused. */
  reader: Reader | null = null;
  /** How long a person the team handed work to must stay quiet before what they wrote goes to the agent. */
  handoffQuietMs = Number(process.env.AYA_HANDOFF_QUIET_MS ?? 30 * 60_000);

  constructor(private team: Team) {
    this.channels.set('mock', new MockChannel());
    this.tracker = new MockTracker(team);
  }

  message(id: string): Message { const m = this.team.db.get<Message>('messages', id); if (!m) throw new TeamError(`сообщение ${id} не найдено`, 404); return m; }
  /**
   * The whole text of a message: for a read result, everything the read brought back, wherever it is kept. The only
   * way the full text of a read reaches anybody; the message itself holds its beginning.
   */
  readText(id: string): string {
    const m = this.message(id);
    if (!m.truncated) return m.finalText ?? m.draftText;
    const r = this.team.db.query<{ text: string }>('SELECT text FROM main.read_bodies WHERE message_id = ? UNION ALL SELECT text FROM archive.read_bodies WHERE message_id = ? LIMIT 1', id, id)[0];
    return r?.text ?? m.finalText ?? m.draftText;
  }
  /** How long the whole texts of these truncated messages are. */
  readLengths(ids: string[]): Map<string, number> {
    if (!ids.length) return new Map();
    const marks = ids.map(() => '?').join(',');
    return new Map(this.team.db.query<{ id: string; n: number }>(`SELECT message_id id, length(text) n FROM main.read_bodies WHERE message_id IN (${marks}) UNION ALL SELECT message_id id, length(text) n FROM archive.read_bodies WHERE message_id IN (${marks})`, ...ids, ...ids).map((r) => [r.id, r.n]));
  }
  messages(projectId?: string, status?: string): Message[] {
    const where: string[] = []; const params: string[] = [];
    if (projectId) { where.push('project_id = ?'); params.push(projectId); }
    if (status) { where.push('status = ?'); params.push(status); }
    return this.team.db.all<Message>('messages', `${where.join(' AND ') || '1=1'} ORDER BY created_at DESC LIMIT 500`, ...params);
  }

  // ------------------------------------------------------------------ style
  lessons(): StyleLesson[] { return this.team.db.all<StyleLesson>('style_lessons', '1=1 ORDER BY created_at'); }
  /** Lessons that apply to this agent writing to this persona, and a version the agent must quote when sending. */
  styleFor(agent: Agent, personaId: string | null): { version: string; lessons: StyleLesson[] } {
    const lessons = this.lessons().filter((l) => l.active && (l.scope === 'all' || (l.scope === 'role' && l.scopeId === agent.roleId) || (l.scope === 'persona' && l.scopeId === personaId)));
    const version = lessons.length ? crypto.createHash('sha1').update(lessons.map((l) => `${l.id}:${l.text}`).join('|')).digest('hex').slice(0, 8) : '0';
    return { version, lessons };
  }
  addLesson(input: { scope: StyleLesson['scope']; scopeId?: string | null; text: string; source?: StyleLesson['source']; before?: string | null; after?: string | null }): StyleLesson {
    if (input.scope !== 'all' && !input.scopeId) throw new TeamError('для охвата «роль» или «адресат» нужно указать, какая роль или адресат');
    const l: StyleLesson = { id: newId('l'), scope: input.scope, scopeId: input.scope === 'all' ? null : input.scopeId!, text: input.text.trim(), source: input.source ?? 'rule', before: input.before ?? null, after: input.after ?? null, active: true, createdAt: now() };
    if (!l.text) throw new TeamError('пустой урок');
    this.team.db.insert('style_lessons', l);
    this.team.emit({ type: 'style.lesson_added', actor: OWNER, summary: `Урок стиля (${l.scope}): ${l.text.slice(0, 120)}`, payload: { lessonId: l.id, scope: l.scope, scopeId: l.scopeId, source: l.source } });
    return l;
  }
  updateLesson(id: string, patch: { text?: string; active?: boolean; scope?: StyleLesson['scope']; scopeId?: string | null }) {
    this.team.db.update('style_lessons', id, patch);
    this.team.emit({ type: 'style.lesson_updated', actor: OWNER, summary: 'Руководство по стилю изменено', payload: { lessonId: id, ...patch } });
  }

  // ------------------------------------------------------------------ policy and rules
  checkPolicy(project: Project, text: string): string[] {
    const out: string[] = [];
    for (const [re, name] of SECRET_PATTERNS) if (re.test(text)) out.push(`похоже на секрет: ${name}`);
    for (const p of project.policy.denyPatterns) { try { if (new RegExp(p, 'i').test(text)) out.push(`запрещено политикой проекта: ${p}`); } catch { /* a broken pattern blocks nothing */ } }
    if (text.length > project.policy.maxChars) out.push(`слишком длинно: ${text.length} знаков при лимите ${project.policy.maxChars}`);
    if (!project.policy.allowCode) for (const block of text.match(/```[\s\S]*?```/g) ?? []) if (block.split('\n').length > 17) out.push('большой фрагмент кода: политика проекта не разрешает отправлять код наружу');
    return out;
  }
  requiresApproval(kind: MessageKind, personaId: string | null): boolean {
    const rows = this.team.db.all<{ kind: string; personaId: string; requireApproval: boolean }>('approval_rules', 'kind = ?', kind);
    const hit = rows.find((r) => r.personaId === personaId) ?? rows.find((r) => r.personaId === '*');
    return hit ? hit.requireApproval : kind !== 'read';   // reading is let through unless the owner asks to see the requests
  }
  setApprovalRule(kind: MessageKind, personaId: string, requireApproval: boolean) {
    this.team.db.run('INSERT INTO approval_rules (kind, persona_id, require_approval) VALUES (?,?,?) ON CONFLICT(kind, persona_id) DO UPDATE SET require_approval = excluded.require_approval', kind, personaId, requireApproval ? 1 : 0);
    this.team.emit({ type: 'gateway.rule_changed', actor: OWNER, summary: `Одобрение сообщений «${kind}»${personaId === '*' ? '' : ` для ${this.team.persona(personaId).name}`}: ${requireApproval ? 'обязательно' : 'снято'}`, payload: { kind, personaId, requireApproval } });
  }
  approvalRules() { return this.team.db.all<{ kind: string; personaId: string; requireApproval: boolean }>('approval_rules'); }

  // ------------------------------------------------------------------ contacts
  contact(agentId: string, personaId: string): Contact | undefined { return this.team.db.one<Contact>('contacts', 'agent_id = ? AND persona_id = ?', agentId, personaId); }
  contacts(): Contact[] { return this.team.db.all<Contact>('contacts', '1=1 ORDER BY created_at DESC'); }
  setContact(agentId: string, personaId: string, status: Contact['status']) {
    const a = this.team.agent(agentId); const p = this.team.persona(personaId);
    this.team.db.run('INSERT INTO contacts (agent_id, persona_id, status, created_at) VALUES (?,?,?,?) ON CONFLICT(agent_id, persona_id) DO UPDATE SET status = excluded.status', agentId, personaId, status, now());
    if (status !== 'pending') this.team.emit({ type: 'gateway.contact', projectId: a.projectId, actor: OWNER, summary: `Контакт ${a.alias} → ${p.name}: ${status === 'approved' ? 'утверждён' : 'отклонён'}`, payload: { agentId, personaId, status } });
    // messages that were waiting for this decision
    const waiting = this.team.db.all<Message>('messages', "agent_id = ? AND persona_id = ? AND status = 'pending_contact'", agentId, personaId);
    // the agent asked and learns the answer; a refusal reaches it with its rejected messages
    if (status === 'approved' && waiting.length) this.team.wake(agentId, 'contact_approved', { personaId }, `contact:${agentId}:${personaId}`);
    for (const m of waiting) {
      if (status === 'approved') void this.advance(m.id);
      else if (status === 'denied') this.reject(m.id, `Владелец не утвердил контакт с ${p.name}.`);
    }
  }

  // ------------------------------------------------------------------ outgoing
  async submit(input: SubmitInput): Promise<Message> {
    const { team } = this;
    const agent = team.agent(input.agentId); const persona = team.persona(input.personaId); const project = team.project(agent.projectId);
    if (persona.contactLimitPerWeek != null) {
      const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString();
      const n = team.db.query<{ n: number }>("SELECT COUNT(*) n FROM messages WHERE persona_id = ? AND direction = 'out' AND status = 'sent' AND sent_at > ?", persona.id, weekAgo)[0]!.n;
      if (n >= persona.contactLimitPerWeek) throw new TeamError(`лимит обращений к ${persona.name} исчерпан (${persona.contactLimitPerWeek} в неделю). Объедини вопросы или предложи владельцу решить самому.`);
    }
    const contact = this.contact(agent.id, persona.id);
    if (contact?.status === 'denied') throw new TeamError(`владелец не утвердил твой контакт с ${persona.name}`);
    const violations = this.checkPolicy(project, input.text);
    // a reply to a Telegram message aya does not have: checked before anything looks up reply_to or the channel
    const ext = input.replyToExternal?.trim() || null;
    if (ext) {
      if (persona.channel !== 'telegram') throw new TeamError(`reply_to_external — только для Telegram: ${persona.name} в канале «${persona.channel}», там отвечай через reply_to`);
      if (input.replyTo) throw new TeamError('reply_to_external и reply_to вместе не указывают: reply_to — для сообщений aya (m_…), reply_to_external — для сообщения Telegram, которого в aya нет');
      if (!/^\d+$/.test(ext)) throw new TeamError('reply_to_external — номер сообщения в Telegram, только цифры (например 1001)');
      if (input.channelId?.trim()) throw new TeamError('reply_to_external нельзя с channel_id: посты в канал есть только в Slack');
      if (input.attachment?.trim()) throw new TeamError('reply_to_external нельзя с attachment: файл в Telegram ответом на сообщение не отправить');
    }
    const origin = input.replyTo ? this.message(input.replyTo) : null;
    if (origin && (origin.personaId !== persona.id || origin.projectId !== project.id)) throw new TeamError('reply_to — сообщение из переписки с этим же человеком в этом проекте');
    if (origin && !origin.threadId) throw new TeamError('у того сообщения ещё нет треда: оно не отправлено');
    const channelId = input.channelId?.trim() || null;
    if (channelId) {
      const open = this.openChannels(project);
      if (!open.includes(channelId)) throw new TeamError(open.length ? `в канал ${channelId} команда не пишет. Владелец открыл: ${open.join(', ')}` : 'владелец не открыл команде ни одного канала: пиши в личку');
      if (persona.channel !== 'slack') throw new TeamError(`${persona.name} не в Slack: в канал его не позвать, пиши как обычно`);
    }
    // a new message in a channel starts its own thread there; a reply goes into the thread it answers
    const threadId = origin?.threadId ?? (channelId ? null : this.threadFor(input.decisionId ?? null, persona.id));
    const file = input.attachment?.trim() || null;
    const attachment = file ? this.attachmentFor(file, persona.channel, threadId) : null;
    const m: Message = {
      id: newId('m'), projectId: project.id, direction: 'out', channel: persona.channel, agentId: agent.id, personaId: persona.id, kind: input.kind,
      threadId, decisionId: input.decisionId ?? null, taskId: input.taskId ?? null,
      draftText: input.text, finalText: null, status: violations.length ? 'blocked' : contact?.status === 'approved' ? 'pending_approval' : 'pending_contact',
      edited: false, violations, externalId: null, rejectReason: null, action: channelId && !origin ? { type: 'channel_post', conversation: channelId } : null, createdAt: now(), sentAt: null,
      ...(attachment ? { attachment } : {}),
      ...(ext ? { replyToExternal: ext } : {}),
    };
    team.db.insert('messages', m);
    if (violations.length) { team.emit({ type: 'gateway.blocked', projectId: project.id, actor: { kind: 'agent', id: agent.id }, decisionId: m.decisionId, taskId: m.taskId, summary: `Сообщение ${agent.alias} → ${persona.name} остановлено политикой: ${violations.join('; ')}`, payload: { messageId: m.id, violations } }); return m; }
    team.emit({ type: 'gateway.drafted', projectId: project.id, actor: { kind: 'agent', id: agent.id }, decisionId: m.decisionId, taskId: m.taskId, summary: `Черновик ${agent.alias} → ${persona.name}`, payload: { messageId: m.id, kind: m.kind } });
    if (!contact) { this.team.db.run('INSERT INTO contacts (agent_id, persona_id, status, created_at) VALUES (?,?,?,?)', agent.id, persona.id, 'pending', now()); team.emit({ type: 'gateway.contact_requested', projectId: project.id, actor: { kind: 'agent', id: agent.id }, summary: `${agent.alias} просит утвердить контакт с ${persona.name}`, payload: { agentId: agent.id, personaId: persona.id } }); }
    if (m.status === 'pending_approval') await this.advance(m.id);
    return this.message(m.id);
  }

  /** A write to the company tracker: the same door, the same approval and log. */
  /** The latest review of a pull request by this account on GitHub. Replaced in tests. */
  reviewOf: (prUrl: string, ghUser: string) => Promise<Review | null> = async (prUrl, ghUser) => {
    const m = PR_URL.exec(prUrl); if (!m) throw new TeamError(`не похоже на ссылку на PR: ${prUrl}`);
    const token = (await run('gh', ['auth', 'token', '--user', ghUser], { timeout: 15_000 }).catch(() => ({ stdout: '' }))).stdout.trim();
    if (!token) throw new TeamError(`нет доступа к GitHub под аккаунтом ${ghUser}`);
    const api = async <T>(p: string) => JSON.parse((await run('gh', ['api', '--paginate', p], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GH_TOKEN: token } })).stdout) as T;
    const base = `repos/${m[1]}/${m[2]}/pulls/${m[3]}/reviews`;
    const mine = (await api<{ id: number; state: string; html_url: string; submitted_at: string; user: { login: string } | null }[]>(base))
      .filter((r) => r.user?.login.toLowerCase() === ghUser.toLowerCase() && ['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED'].includes(r.state)).sort((a, b) => a.submitted_at.localeCompare(b.submitted_at));
    const picked = await pickReview(mine, async (id) => (await api<{ in_reply_to_id?: number }[]>(`${base}/${id}/comments`)).filter((c) => !c.in_reply_to_id).length);
    if (!picked) return null;
    const { last, comments } = picked;
    const pull = await api<{ state: string }>(`repos/${m[1]}/${m[2]}/pulls/${m[3]}`);
    return { state: last.state.toLowerCase() as Review['state'], url: last.html_url, comments, open: pull.state === 'open' };
  };

  /** The channels the owner opened for the team to write in: the ones he listed and the review channel. */
  openChannels(project: Project): string[] {
    return [...new Set([...(project.writeChannels ?? '').split(',').map((x) => x.trim()).filter(Boolean), ...(project.reviewChannel ? [project.reviewChannel] : [])])];
  }

  /**
   * An answer in a thread of a channel the owner opened for the team. It goes out in the owner's name, so it always
   * waits for the owner unless the owner lifted that. The thread has to exist: a wrong mark would start a new
   * conversation in front of the whole channel.
   */
  async submitThreadReply(input: { agentId: string; channelId: string; threadTs: string; text: string; taskId?: string | null; attachment?: string | null }): Promise<Message> {
    const { team } = this; const agent = team.agent(input.agentId); const project = team.project(agent.projectId);
    // the review channel is one the team already writes in: a thread there can be answered too
    const allowed = this.openChannels(project);
    if (!allowed.includes(input.channelId)) throw new TeamError(allowed.length ? `в канал ${input.channelId} команда не пишет. Владелец открыл для ответов в тредах: ${allowed.join(', ')}` : 'владелец не открыл ни одного канала для ответов команды');
    if (!/^\d+\.\d+$/.test(input.threadTs)) throw new TeamError('thread_ts — метка времени первого сообщения треда, вида 1796133144.738129');
    if (!input.text.trim()) throw new TeamError('пустой текст');
    const channel = this.channels.get('slack');
    if (!channel?.replies) throw new TeamError('канал Slack не подключён');
    const threadId = `${input.channelId}:${input.threadTs}`;
    const file = input.attachment?.trim() || null;
    const attachment = file ? this.attachmentFor(file, 'slack', threadId) : null;
    const thread = await channel.replies([{ threadId, after: '0.000000' }]);
    if (!thread.some((x) => x.ts === input.threadTs)) throw new TeamError('в этом канале нет треда с такой меткой времени: нужна метка первого сообщения треда');
    const violations = this.checkPolicy(project, input.text);
    const m: Message = {
      id: newId('m'), projectId: project.id, direction: 'out', channel: 'slack', agentId: agent.id, personaId: null, kind: 'thread_reply', threadId, decisionId: null, taskId: input.taskId ?? null,
      draftText: input.text.trim(), finalText: null, status: violations.length ? 'blocked' : 'pending_approval', edited: false, violations, externalId: null, rejectReason: null,
      action: { type: 'thread_reply', conversation: input.channelId, ts: input.threadTs }, createdAt: now(), sentAt: null,
      ...(attachment ? { attachment } : {}),
    };
    team.db.insert('messages', m);
    if (violations.length) { team.emit({ type: 'gateway.blocked', projectId: project.id, actor: { kind: 'agent', id: agent.id }, summary: `Ответ в тред остановлен политикой: ${violations.join('; ')}`, payload: { messageId: m.id, violations } }); return m; }
    team.emit({ type: 'gateway.drafted', projectId: project.id, actor: { kind: 'agent', id: agent.id }, taskId: m.taskId, summary: `Черновик ${agent.alias} → тред в канале ${input.channelId}`, payload: { messageId: m.id, kind: 'thread_reply' } });
    await this.advance(m.id);
    return this.message(m.id);
  }

  /**
   * An emoji reaction on a Slack message, in the owner's name, after his approval as any word of his. The message is
   * one aya knows (it came in or went out in this project), or one in a channel the owner opened for the team.
   */
  async submitReaction(input: { agentId: string; messageId?: string | null; channelId?: string | null; ts?: string | null; emoji: string; taskId?: string | null }): Promise<Message> {
    const { team } = this; const agent = team.agent(input.agentId); const project = team.project(agent.projectId);
    const emoji = input.emoji.trim().replace(/^:|:$/g, '');
    if (!/^[a-z0-9_+'-]+$/.test(emoji)) throw new TeamError('emoji — имя реакции Slack без двоеточий, например ok_hand, white_check_mark, eyes');
    let conversation: string; let ts: string;
    if (input.messageId) {
      const m = team.db.get<Message>('messages', input.messageId);
      if (!m || m.projectId !== project.id) throw new TeamError(`сообщения ${input.messageId} в проекте нет`);
      if (m.channel !== 'slack') throw new TeamError('реакции ставятся только на сообщения Slack');
      const conv = (m.action && 'conversation' in m.action ? m.action.conversation : null) ?? m.threadId?.split(':')[0] ?? null;
      if (!conv || !m.externalId) throw new TeamError('у этого сообщения нет метки в Slack: укажи channel_id и ts');
      conversation = conv; ts = m.externalId;
    } else {
      if (!input.channelId || !input.ts) throw new TeamError('укажи message_id сообщения из aya или channel_id и ts');
      if (!/^\d+\.\d+$/.test(input.ts)) throw new TeamError('ts — метка времени сообщения, вида 1796133144.738129');
      const open = this.openChannels(project);
      if (!open.includes(input.channelId)) throw new TeamError(open.length ? `в канале ${input.channelId} команда не отвечает. Открыты: ${open.join(', ')}. Для другого сообщения укажи его message_id из aya` : 'владелец не открыл команде каналы Slack: укажи message_id сообщения из aya');
      conversation = input.channelId; ts = input.ts;
    }
    if (!this.channels.get('slack')?.react) throw new TeamError('канал Slack не подключён или не умеет ставить реакции');
    const m: Message = {
      id: newId('m'), projectId: project.id, direction: 'out', channel: 'slack', agentId: agent.id, personaId: null, kind: 'reaction', threadId: null, decisionId: null, taskId: input.taskId ?? null,
      draftText: `:${emoji}:`, finalText: null, status: 'pending_approval', edited: false, violations: [], externalId: null, rejectReason: null,
      action: { type: 'reaction', conversation, ts, emoji }, createdAt: now(), sentAt: null,
    };
    team.db.insert('messages', m);
    team.emit({ type: 'gateway.drafted', projectId: project.id, actor: { kind: 'agent', id: agent.id }, taskId: m.taskId, summary: `${agent.alias}: реакция :${emoji}: на сообщение в канале ${conversation}`, payload: { messageId: m.id, kind: 'reaction' } });
    await this.advance(m.id);
    return this.message(m.id);
  }

  /** What GitHub says about a pull request. Replaced in tests. */
  pullOf: (prUrl: string, ghUser: string) => Promise<PullInfo> = async (prUrl, ghUser) => {
    const m = PR_URL.exec(prUrl); if (!m) throw new TeamError(`не похоже на ссылку на PR: ${prUrl}`);
    const token = (await run('gh', ['auth', 'token', '--user', ghUser], { timeout: 15_000 }).catch(() => ({ stdout: '' }))).stdout.trim();
    if (!token) throw new TeamError(`нет доступа к GitHub под аккаунтом ${ghUser}`);
    const p = JSON.parse((await run('gh', ['api', `repos/${m[1]}/${m[2]}/pulls/${m[3]}`], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GH_TOKEN: token } })).stdout) as { state: string; draft?: boolean; created_at: string; title: string; user: { login: string } | null };
    return { author: p.user?.login ?? '', open: p.state === 'open', draft: !!p.draft, createdAt: p.created_at, title: p.title };
  };

  /**
   * Announces the owner's own pull request in the review channel, the way the team announces theirs, so the
   * reviewers see it. That it is the owner's, open, not a draft, recent enough and not announced yet is checked
   * here against the code host and the channel; the text is a template.
   */
  async submitReviewRequest(input: { agentId: string; prUrl: string }): Promise<{ already: boolean; message: Message | null }> {
    const { team } = this; const agent = team.agent(input.agentId); const project = team.project(agent.projectId);
    if (!project.reviewChannel) throw new TeamError('у проекта не задан канал ревью');
    if (!project.ghUser) throw new TeamError('у проекта не задан аккаунт GitHub владельца');
    if (!project.announceSince) throw new TeamError('в проекте не включено объявление PR владельца: не задано, с какого момента их объявлять');
    const mentions = (project.reviewers ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    if (!mentions.length || mentions.some((x) => !/^[UW][A-Z0-9]{6,}$/.test(x))) throw new TeamError('в проекте не заданы ревьюеры (идентификаторы Slack через запятую)');
    const prUrl = input.prUrl.trim().replace(/[#?].*$/, '').replace(/\/(files|commits|checks)?$/, '');
    const pr = PR_URL.exec(prUrl); if (!pr) throw new TeamError(`не похоже на ссылку на PR: ${input.prUrl}`);
    const channel = this.channels.get('slack');
    if (!channel?.mentions) throw new TeamError('канал Slack не подключён или не умеет искать');
    const info = await this.pullOf(prUrl, project.ghUser);
    if (info.author.toLowerCase() !== project.ghUser.toLowerCase()) throw new TeamError(`${prUrl} открыт не владельцем (${info.author}): объявляем только его PR`);
    if (!info.open) throw new TeamError(`${prUrl} уже слит или закрыт`);
    if (info.draft) throw new TeamError(`${prUrl} — черновик: объявим, когда он будет готов к ревью`);
    if (info.createdAt < project.announceSince) throw new TeamError(`${prUrl} создан раньше ${project.announceSince}: старые PR не объявляем`);
    const before = team.db.all<Message>('messages', "project_id = ? AND kind = 'review_request' AND status IN ('sent','pending_approval')", project.id).some((x) => x.action?.type === 'review_request' && x.action.prUrl === prUrl);
    if (before || await channel.mentions(project.reviewChannel, `${pr[1]}/${pr[2]}/pull/${pr[3]}`)) return { already: true, message: null };
    const text = `${mentions.map((x) => `<@${x}>`).join(' ')} Ready to review: ${prUrl}\n${info.title}`;
    const m: Message = {
      id: newId('m'), projectId: project.id, direction: 'out', channel: 'slack', agentId: agent.id, personaId: null, kind: 'review_request', threadId: null, decisionId: null, taskId: null,
      draftText: text, finalText: null, status: 'pending_approval', edited: false, violations: [], externalId: null, rejectReason: null,
      action: { type: 'review_request', conversation: project.reviewChannel, prUrl }, createdAt: now(), sentAt: null,
    };
    team.db.insert('messages', m);
    team.emit({ type: 'gateway.drafted', projectId: project.id, actor: { kind: 'agent', id: agent.id }, summary: `Объявление PR в канале ревью: ${prUrl}`, payload: { messageId: m.id, kind: 'review_request' } });
    await this.advance(m.id);
    return { already: false, message: this.message(m.id) };
  }

  /**
   * Shows the owner's review of a pull request where the team announced it: a line in the thread and a reaction on
   * the message, as the channel's own rules ask. The agent only points at the pull request and the message. That the
   * owner did review it, and how, is read from the code host here, and the text is not the agent's.
   */
  async submitReviewMark(input: { agentId: string; prUrl: string; slackTs: string }): Promise<{ already: boolean; message: Message | null; review: Review }> {
    const { team } = this; const agent = team.agent(input.agentId); const project = team.project(agent.projectId);
    if (!project.reviewChannel) throw new TeamError('у проекта не задан канал ревью');
    if (!project.ghUser) throw new TeamError('у проекта не задан аккаунт GitHub владельца');
    const prUrl = input.prUrl.trim().replace(/[/#?].*$/, (tail) => (/^\/(files|commits|checks)?$/.test(tail) || /^[#?]/.test(tail) ? '' : tail));
    const pr = PR_URL.exec(prUrl); if (!pr) throw new TeamError(`не похоже на ссылку на PR: ${input.prUrl}`);
    if (!/^\d+\.\d+$/.test(input.slackTs)) throw new TeamError('slack_ts — метка времени сообщения в канале, вида 1796053320.513489');
    const channel = this.channels.get('slack');
    if (!channel?.replies || !channel.react) throw new TeamError('канал Slack не подключён или не умеет ставить реакции');
    const review = await this.reviewOf(prUrl, project.ghUser);
    if (!review) throw new TeamError(`на GitHub нет ревью владельца по ${prUrl}: отмечать нечего`);
    // a mark on a finished pull request tells nobody anything and only pings the thread
    if (!review.open) throw new TeamError(`${prUrl} уже слит или закрыт: отметка в канале не нужна`);
    const threadId = `${project.reviewChannel}:${input.slackTs}`;
    const thread = await channel.replies([{ threadId, after: '0.000000' }]);
    const parent = thread.find((x) => x.ts === input.slackTs);
    if (!parent) throw new TeamError('в канале ревью нет сообщения с такой меткой времени');
    if (!parent.text.includes(`github.com/${pr[1]}/${pr[2]}/pull/${pr[3]}`)) throw new TeamError('это сообщение в канале ревью не про этот PR');
    const reviewId = /pullrequestreview-(\d+)/.exec(review.url)?.[0] ?? review.url;
    const before = team.db.all<Message>('messages', "project_id = ? AND kind = 'review_mark' AND status IN ('sent','pending_approval')", project.id).some((x) => x.action?.type === 'review_mark' && x.action.reviewUrl === review.url);
    if (before || thread.some((x) => x.text.includes(reviewId))) return { already: true, message: null, review };
    const head = review.state === 'approved' ? 'Approved' : review.state === 'changes_requested' ? 'Changes requested' : 'Commented';
    const text = `${head}: ${review.comments} ${review.comments === 1 ? 'comment' : 'comments'} — ${review.url}`;
    const m: Message = {
      id: newId('m'), projectId: project.id, direction: 'out', channel: 'slack', agentId: agent.id, personaId: null, kind: 'review_mark', threadId, decisionId: null, taskId: null,
      draftText: text, finalText: null, status: 'pending_approval', edited: false, violations: [], externalId: null, rejectReason: null,
      action: { type: 'review_mark', conversation: project.reviewChannel, ts: input.slackTs, emoji: review.state === 'approved' ? 'white_check_mark' : 'speech_balloon', prUrl, reviewUrl: review.url }, createdAt: now(), sentAt: null,
    };
    team.db.insert('messages', m);
    team.emit({ type: 'gateway.drafted', projectId: project.id, actor: { kind: 'agent', id: agent.id }, summary: `Отметка ревью в канале: ${prUrl} — ${text}`, payload: { messageId: m.id, kind: 'review_mark' } });
    await this.advance(m.id);
    return { already: false, message: this.message(m.id), review };
  }

  /** A bare change of status is a kind of its own: the owner may let it through while comments, which people read, still wait for him. */
  async submitTracker(input: { agentId: string; key: string; status?: string; comment?: string; attachment?: string; taskId?: string | null }): Promise<Message> {
    const { team } = this; const agent = team.agent(input.agentId); const project = team.project(agent.projectId);
    if (!(await this.tracker.get(input.key))) throw new TeamError(`задача ${input.key} не найдена в трекере`);
    const file = input.attachment?.trim() || undefined;
    let attached = '';
    if (file) attached = `Вложение: ${attachmentLabel(checkAttachment(file))}, ${file}`;
    const text = [input.status ? `Статус → ${input.status}` : '', input.comment ? `Комментарий: ${input.comment}` : '', attached].filter(Boolean).join('\n');
    if (!text) throw new TeamError('нужен статус, комментарий или вложение');
    const violations = this.checkPolicy(project, input.comment ?? '');
    const m: Message = {
      id: newId('m'), projectId: project.id, direction: 'out', channel: 'tracker', agentId: agent.id, personaId: null, kind: input.comment ? 'tracker' : 'tracker_status', threadId: input.key, decisionId: null, taskId: input.taskId ?? null,
      draftText: text, finalText: null, status: violations.length ? 'blocked' : 'pending_approval', edited: false, violations, externalId: null, rejectReason: null,
      action: { type: 'tracker_update', key: input.key, status: input.status, comment: input.comment, ...(file ? { attachment: file } : {}) }, createdAt: now(), sentAt: null,
    };
    team.db.insert('messages', m);
    if (violations.length) { team.emit({ type: 'gateway.blocked', projectId: project.id, actor: { kind: 'agent', id: agent.id }, summary: `Запись в трекер остановлена политикой: ${violations.join('; ')}`, payload: { messageId: m.id, violations } }); return m; }
    team.emit({ type: 'gateway.drafted', projectId: project.id, actor: { kind: 'agent', id: agent.id }, taskId: m.taskId, summary: `Запись в трекер ${input.key}: ${text.replace(/\n/g, '; ')}`, payload: { messageId: m.id, kind: 'tracker' } });
    await this.advance(m.id);
    return this.message(m.id);
  }

  /** A new issue in the tracker: people will read it, so it is a text like a comment, with the same approval and log. */
  async submitTrackerCreate(input: { agentId: string; project?: string; type?: string; title: string; description: string; labels?: string[]; components?: string[]; taskId?: string | null }): Promise<Message> {
    const { team } = this; const agent = team.agent(input.agentId); const project = team.project(agent.projectId);
    const key = (input.project ?? (/^[A-Z][A-Z0-9]*$/.test(project.trackerProject ?? '') ? project.trackerProject! : '')).trim();
    if (!/^[A-Z][A-Z0-9]*$/.test(key)) throw new TeamError('укажи ключ проекта в трекере (project), например APP');
    const title = input.title.trim(); const description = input.description.trim();
    if (!title) throw new TeamError('нужен заголовок задачи');
    const issueType = input.type?.trim() || 'Task'; const labels = (input.labels ?? []).map((l) => l.trim()).filter(Boolean);
    if (labels.some((l) => /\s/.test(l))) throw new TeamError('метка в трекере не может содержать пробелов');
    const components = (input.components ?? []).map((x) => x.trim()).filter(Boolean);
    // what the tracker will refuse is said now, to the agent, not after the owner has approved the text
    const need = await this.tracker.requirements?.(key, issueType);
    if (need) {
      const unknown = components.filter((x) => !need.components.some((n) => n.toLowerCase() === x.toLowerCase()));
      if (unknown.length) throw new TeamError(`в ${key} нет компонентов ${unknown.join(', ')}. Есть: ${need.components.join(', ') || 'никаких'}`);
      if (need.required.includes('components') && !components.length) throw new TeamError(`в ${key} компонент обязателен: укажи components, один из: ${need.components.join(', ')}`);
      const other = need.required.filter((f) => f !== 'components');
      if (other.length) throw new TeamError(`в ${key} для типа ${issueType} обязательны поля, которые этим инструментом не заполнить: ${other.join(', ')}`);
    }
    const text = [`Новая задача в ${key} (${issueType}${components.length ? `, компоненты: ${components.join(', ')}` : ''}${labels.length ? `, метки: ${labels.join(', ')}` : ''})`, `Заголовок: ${title}`, description ? `Описание:\n${description}` : ''].filter(Boolean).join('\n');
    const violations = this.checkPolicy(project, `${title}\n${description}`);
    const m: Message = {
      id: newId('m'), projectId: project.id, direction: 'out', channel: 'tracker', agentId: agent.id, personaId: null, kind: 'tracker', threadId: null, decisionId: null, taskId: input.taskId ?? null,
      draftText: text, finalText: null, status: violations.length ? 'blocked' : 'pending_approval', edited: false, violations, externalId: null, rejectReason: null,
      action: { type: 'tracker_create', project: key, issueType, title, description, labels, ...(components.length ? { components } : {}) }, createdAt: now(), sentAt: null,
    };
    team.db.insert('messages', m);
    if (violations.length) { team.emit({ type: 'gateway.blocked', projectId: project.id, actor: { kind: 'agent', id: agent.id }, summary: `Новая задача в трекере остановлена политикой: ${violations.join('; ')}`, payload: { messageId: m.id, violations } }); return m; }
    team.emit({ type: 'gateway.drafted', projectId: project.id, actor: { kind: 'agent', id: agent.id }, taskId: m.taskId, summary: `Новая задача в трекере ${key}: ${title}`, payload: { messageId: m.id, kind: 'tracker' } });
    await this.advance(m.id);
    return this.message(m.id);
  }

  /**
   * An agent asks to read something outside. Let through at once the result is returned; when the owner wants to see
   * such requests first, the agent is woken with the result after the approval.
   */
  async submitRead(input: { agentId: string; request: string; reason: string; taskId?: string | null; tool?: string | null; params?: Record<string, unknown> | null }): Promise<{ request: Message; result: Message | null }> {
    const { team } = this; const agent = team.agent(input.agentId);
    // `table`: the hand reads, one read tool with its parameters, no model; `current`: the connector session, as before
    const hand = this.handFor();
    let action: Message['action'] = null;
    if (hand) {
      const tool = input.tool?.trim().replace(/^mcp__claude_ai_Slack__/, '') ?? '';
      if (!tool) throw new TeamError('в режиме table укажи tool и params: один вызов инструмента чтения Slack');
      if (!READ_TOOLS.includes(tool)) throw new TeamError(`${tool} — не инструмент чтения Slack. Можно: ${READ_TOOLS.join(', ')}`);
      const off = hand.offReason(); if (off) throw new TeamError(off);
      // a read through the hand is decided where every hand call is: the table's level of ext.read for this role.
      // Grants are not spent here: a read the level puts to the owner waits for him
      const params = input.params ?? {}; const role = team.role(agent.roleId).name;
      const call = { kind: 'outside_call' as const, server: SERVER, tool, params, readOnly: true };
      const d = decide({ agentId: agent.id, role, projectId: agent.projectId, taskId: input.taskId ?? null, mode: 'table', klass: 'ext.read', call, hash: callHash(call, maskValues({ team })) }, { table: team.guardTable, grants: noGrants });
      if (d.action === 'refuse') throw new TeamError(d.reason);
      action = { type: 'hand_read', tool, params, decision: d.action };
    } else if (!this.reader) throw new TeamError('чтение внешнего мира не подключено');
    const m: Message = {
      id: newId('m'), projectId: agent.projectId, direction: 'out', channel: 'slack', agentId: agent.id, personaId: null, kind: 'read', threadId: null, decisionId: null, taskId: input.taskId ?? null,
      draftText: input.request.trim(), finalText: null, status: 'pending_approval', edited: false, violations: [], externalId: null, rejectReason: null, action, createdAt: now(), sentAt: null,
    };
    team.db.insert('messages', m);
    team.emit({ type: 'gateway.read_requested', projectId: m.projectId, actor: { kind: 'agent', id: agent.id }, taskId: m.taskId, summary: `${agent.alias} просит прочитать в Slack: ${m.draftText.slice(0, 140)}`, payload: { messageId: m.id, reason: input.reason } });
    if (this.requiresApproval('read', null) || (action?.type === 'hand_read' && action.decision === 'ask_owner')) {
      team.emit({ type: 'gateway.approval_needed', projectId: m.projectId, actor: SYSTEM, taskId: m.taskId, summary: 'Запрос на чтение ждёт одобрения владельца', payload: { messageId: m.id } });
      return { request: m, result: null };
    }
    return { request: this.message(m.id), result: await this.performRead(m.id, m.draftText, false) };
  }

  /** The read itself. What came back is kept as an incoming message of the same thread: raw, as data. */
  private async performRead(id: string, request: string, wake: boolean): Promise<Message> {
    const { team } = this; const m = this.message(id); const agent = team.agent(m.agentId!);
    let read;
    try { read = m.action?.type === 'hand_read' ? await this.handRead(m, m.action.tool, m.action.params, wake ? null : m.action.decision ?? 'run') : await this.reader!.read(request); } catch (e) {
      const reason = `Прочитать не удалось: ${e instanceof Error ? e.message : String(e)}`;
      team.db.update('messages', m.id, { status: 'rejected', rejectReason: reason });
      team.emit({ type: 'gateway.read_failed', projectId: m.projectId, actor: SYSTEM, taskId: m.taskId, summary: `Чтение для ${agent.alias} не удалось: ${reason.slice(0, 200)}`, payload: { messageId: m.id } });
      if (wake) { team.wake(agent.id, 'message_rejected', { messageId: m.id }); return this.message(m.id); }
      throw new TeamError(reason);
    }
    team.db.update('messages', m.id, { status: 'sent', finalText: request, threadId: m.id, sentAt: now() });
    const result = this.storeReadResult(m, read.text);
    team.emit({ type: 'gateway.read_done', projectId: m.projectId, actor: { kind: 'agent', id: agent.id }, taskId: m.taskId, summary: `Прочитано в Slack для ${agent.alias}: ${read.calls.filter((c) => !c.isError).map((c) => c.tool).join(', ')}`, payload: { messageId: m.id, resultId: result.id, calls: read.calls.map((c) => ({ tool: c.tool, input: c.input, isError: c.isError })) } });
    if (wake) team.wake(agent.id, 'read_result', { messageId: result.id, requestId: m.id });
    return result;
  }

  /** The hand, when the gateway works through it: `table` mode with the hand assembled. Null: the old channels and reader. */
  private handFor() { return this.team.hand && guardMode(this.team.db) === 'table' ? this.team.hand : null; }

  /** A read in `table` mode: one exact call of a Slack read tool through the hand, logged as `ext.read`. */
  /** `decision`: what the decision point said, for a read made at once; null: the owner approved it just now. */
  private async handRead(m: Message, tool: string, params: Record<string, unknown>, decision: 'run' | 'run_review' | 'ask_owner' | null): Promise<{ calls: { tool: string; input: unknown; output: string; isError: boolean }[]; text: string }> {
    const hand = this.team.hand;
    if (!hand) throw new Error('рука не подключена');
    const agent = this.team.agent(m.agentId!); const role = this.team.role(agent.roleId).name;
    const level = this.team.guardTable.decide('ext.read', role, m.projectId);
    const r = await hand.call(SERVER, tool, params, { agentId: agent.id, role, projectId: m.projectId, taskId: m.taskId, klass: 'ext.read', level, decision: decision ?? 'run', mode: guardMode(this.team.db), why: m.draftText.slice(0, 300), requestId: m.id, approved: decision === null });
    if (r.isError) throw new Error(`Slack ответил ошибкой: ${r.output.slice(0, 300)}`);
    let text = `### ${tool} ${JSON.stringify(params)}\n${r.text}`;
    if (text.length > MAX_READ_CHARS) text = `${text.slice(0, MAX_READ_CHARS)}\n\n[обрезано: ответ длиннее ${MAX_READ_CHARS} знаков, уточни параметры]`;
    return { calls: [{ tool, input: params, output: r.output, isError: false }], text };
  }

  // ------------------------------------------------------------------ connector calls through the hand
  /**
   * A call of a connector tool the guard put to the owner (level 1, or every call in `current`). It waits for the
   * approval like a message; on approval the hand makes exactly this call and the agent is woken with what it brought.
   */
  async submitOutsideCall(input: { agentId: string; taskId: string | null; server: string; tool: string; params: Record<string, unknown>; klass: string; hash: string; guardRowId: string; why: string }): Promise<Message> {
    const { team } = this; const agent = team.agent(input.agentId);
    let shown = JSON.stringify(input.params, null, 1); if (shown.length > 2000) shown = `${shown.slice(0, 2000)}…`;
    const m: Message = {
      id: newId('m'), projectId: agent.projectId, direction: 'out', channel: 'hand', agentId: agent.id, personaId: null, kind: 'outside_call', threadId: null, decisionId: null, taskId: input.taskId,
      draftText: `${input.server} / ${input.tool} (${input.klass})\nЗачем: ${input.why}\nПараметры: ${shown}`, finalText: null, status: 'pending_approval', edited: false, violations: [], externalId: null, rejectReason: null,
      action: { type: 'outside_call', server: input.server, tool: input.tool, params: input.params, klass: input.klass, hash: input.hash, guardRowId: input.guardRowId, why: input.why }, createdAt: now(), sentAt: null,
    };
    team.db.insert('messages', m);
    team.emit({ type: 'gateway.drafted', projectId: m.projectId, actor: { kind: 'agent', id: agent.id }, taskId: m.taskId, summary: `${agent.alias} просит вызвать ${input.server} / ${input.tool}: ${input.why.slice(0, 140)}`, payload: { messageId: m.id, kind: m.kind } });
    team.emit({ type: 'gateway.approval_needed', projectId: m.projectId, actor: SYSTEM, taskId: m.taskId, summary: 'Вызов коннектора ждёт одобрения владельца', payload: { messageId: m.id } });
    return m;
  }

  /** The approved call: the hand makes it, the result is kept like a read's, the agent is woken with it. */
  private async performOutsideCall(m: Message): Promise<void> {
    const { team } = this; const a = m.action;
    if (a?.type !== 'outside_call') throw new TeamError('у сообщения нет вызова коннектора');
    if (!team.hand) throw new TeamError('рука не подключена: вызов не выполнить');
    const agent = team.agent(m.agentId!); const role = team.role(agent.roleId).name;
    const klass = a.klass as ClassId;
    const level = team.guardTable.decide(klass, role, m.projectId);
    let r;
    try {
      r = await team.hand.call(a.server, a.tool, a.params, { agentId: agent.id, role, projectId: m.projectId, taskId: m.taskId, klass, level, decision: 'run', mode: guardMode(team.db), why: `одобрено владельцем: ${a.why}`, requestId: m.id, approved: true });
    } catch (e) { throw new TeamError(e instanceof HandOff ? e.message : `вызов не выполнен: ${e instanceof Error ? e.message : String(e)}`); }
    team.db.update('messages', m.id, { status: 'sent', finalText: m.draftText, threadId: m.id, sentAt: now() });
    const result = this.storeReadResult(m, `${r.isError ? '[коннектор ответил ошибкой]\n' : ''}${r.text}`, 'outside_call', 'hand');
    team.emit({ type: 'gateway.sent', projectId: m.projectId, actor: { kind: 'agent', id: agent.id }, taskId: m.taskId, summary: `Вызов ${a.server} / ${a.tool} для ${agent.alias} выполнен${r.isError ? ' (коннектор ответил ошибкой)' : ''}`, payload: { messageId: m.id, resultId: result.id, kind: m.kind } });
    team.wake(agent.id, 'outside_result', { messageId: result.id, requestId: m.id });
  }

  /**
   * Where an approved Slack text goes out: through the hand in `table` (exact calls, no model, a log row each), the
   * connector session in `current`. The watchers' reads stay on the connector either way.
   */
  private slackOut(m: Message, approved: boolean): Channel | undefined {
    const hand = this.handFor();
    if (!hand || !m.agentId) return this.channels.get('slack');
    const agent = this.team.agent(m.agentId); const role = this.team.role(agent.roleId).name;
    return new HandSlackChannel(hand, { agentId: agent.id, role, projectId: m.projectId, taskId: m.taskId, mode: 'table', requestId: m.id, approved, readLevel: this.team.guardTable.decide('ext.read', role, m.projectId) }, { upload: this.upload ?? undefined });
  }
  /** Posts a file's bytes to Slack's upload address in `table` mode; replaced in tests. */
  upload: ((url: string, bytes: Buffer, type: string) => Promise<void>) | null = null;

  /**
   * What a read brought back, kept as an incoming message of the request's thread. Raw Slack output runs to tens of
   * thousands of characters: the message keeps its beginning, the whole text is kept apart.
   */
  private storeReadResult(m: Message, text: string, kind: MessageKind = 'read', channel = 'slack'): Message {
    // counted in characters, as the migration's substr() counts them: a cut never splits a character in two
    let end = 0; for (let n = 0; end < text.length && n < PREVIEW; n++) end += text.codePointAt(end)! > 0xffff ? 2 : 1;
    const truncated = end < text.length; const preview = truncated ? text.slice(0, end) : text;
    const result: Message = {
      id: newId('m'), projectId: m.projectId, direction: 'in', channel, agentId: m.agentId, personaId: null, kind, threadId: m.id, decisionId: null, taskId: m.taskId,
      draftText: preview, finalText: preview, status: 'received', edited: false, violations: [], externalId: null, rejectReason: null, action: null, createdAt: now(), sentAt: null, truncated,
    };
    this.team.db.tx(() => {
      this.team.db.insert('messages', result);
      if (truncated) this.team.db.insert('read_bodies', { messageId: result.id, text });
    });
    return result;
  }

  // ------------------------------------------------------------------ standing reads of watchers
  /** The channel watchers read Slack through: the one that can read a channel's history. */
  watchChannel(): Channel | undefined { return this.channels.get('slack')?.history ? this.channels.get('slack') : [...this.channels.values()].find((c) => c.history); }
  /** The standing read of a watcher still waiting for the owner, if there is one. */
  pendingWatch(scheduleId: string): Message | undefined {
    return this.team.db.all<Message>('messages', "kind = 'read' AND direction = 'out' AND status = 'pending_approval'").find((m) => m.action?.type === 'watch' && m.action.scheduleId === scheduleId);
  }
  /** Whether a Slack source may be read by the clock without the owner's look: a channel opened to the team, or reads let through. */
  watchFree(project: Project, channel: string): boolean { return this.openChannels(project).includes(channel) || !this.requiresApproval('read', null); }

  /**
   * A watcher asks to read Slack by the clock. It goes the way of every read request, as one message for the owner
   * that says what will be read, how often and that it is standing, not one read. Until the owner lets it, the watcher
   * is off. A request of the same watcher still waiting is replaced: only the latest sources are asked about.
   */
  submitWatch(input: { scheduleId: string; agentId: string; title: string; when: string; sources: { channel: string; thread?: string; from?: string }[] }): Message {
    const { team } = this; const agent = team.agent(input.agentId);
    const old = this.pendingWatch(input.scheduleId);
    if (old) team.db.update('messages', old.id, { status: 'rejected', rejectReason: 'Заменён новым запросом того же наблюдения.' });
    const lines = input.sources.map((x) => `- канал ${x.channel}${x.thread ? `, только тред ${x.thread}` : ', новые сообщения канала (не ответы в тредах)'}${x.from ? `, только сообщения от ${x.from}` : ', от любых авторов'}`);
    const m: Message = {
      id: newId('m'), projectId: agent.projectId, direction: 'out', channel: 'slack', agentId: agent.id, personaId: null, kind: 'read', threadId: null, decisionId: null, taskId: null,
      draftText: `Постоянное наблюдение по расписанию, не разовое чтение: ${agent.alias} просит читать Slack ${input.when} (проверка «${input.title}»). Код aya сам смотрит новое и будит агента, только когда оно есть; каждая находка будет видна здесь как результат чтения.\n${lines.join('\n')}`,
      finalText: null, status: 'pending_approval', edited: false, violations: [], externalId: null, rejectReason: null, action: { type: 'watch', scheduleId: input.scheduleId }, createdAt: now(), sentAt: null,
    };
    team.db.insert('messages', m);
    team.emit({ type: 'gateway.read_requested', projectId: m.projectId, actor: { kind: 'agent', id: agent.id }, summary: `${agent.alias} просит постоянно читать в Slack: ${input.sources.map((x) => x.channel).join(', ')}, ${input.when}`, payload: { messageId: m.id, scheduleId: input.scheduleId, standing: true } });
    team.emit({ type: 'gateway.approval_needed', projectId: m.projectId, actor: SYSTEM, summary: 'Запрос на постоянное чтение Slack ждёт одобрения владельца', payload: { messageId: m.id } });
    return m;
  }

  private watchQueue: { read: WatchRead; resolve: (r: WatchReadResult) => void; reject: (e: unknown) => void }[] = [];
  private watchFlushing: NodeJS.Immediate | null = null;
  /**
   * One read of a watcher. The reads asked for in the same moment (every watcher due in one tick) go to Slack in one
   * service session. `key` tells the results apart and must be unique among them.
   */
  readWatch(read: WatchRead): Promise<WatchReadResult> {
    if (!this.watchChannel()) return Promise.reject(new TeamError('чтение Slack для наблюдения не подключено'));
    return new Promise((resolve, reject) => {
      this.watchQueue.push({ read, resolve, reject });
      this.watchFlushing ??= setImmediate(() => { void this.flushWatch(); });
    });
  }
  private async flushWatch() {
    this.watchFlushing = null;
    const batch = this.watchQueue.splice(0); const channel = this.watchChannel();
    if (!batch.length) return;
    try {
      if (!channel?.history) throw new TeamError('чтение Slack для наблюдения не подключено');
      const res = await channel.history(batch.map((b) => b.read));
      for (const b of batch) b.resolve(res.find((r) => r.key === b.read.key) ?? { key: b.read.key, error: 'Slack не ответил на это чтение' });
    } catch (e) { for (const b of batch) b.reject(e); }
  }

  /**
   * What a watcher found in Slack, shown to the owner as a read: the standing request named once more with what was
   * read, and the raw output as its result, by the same path as any read. A look that found nothing leaves no trace here.
   */
  recordWatchFind(input: { scheduleId: string; agentId: string; title: string; what: string; text: string }): Message {
    const { team } = this; const agent = team.agent(input.agentId);
    const id = newId('m');
    const req: Message = {
      id, projectId: agent.projectId, direction: 'out', channel: 'slack', agentId: agent.id, personaId: null, kind: 'read', threadId: id, decisionId: null, taskId: null,
      draftText: `Наблюдение «${input.title}»: ${input.what}`, finalText: `Наблюдение «${input.title}»: ${input.what}`, status: 'sent', edited: false, violations: [], externalId: null, rejectReason: null,
      action: { type: 'watch', scheduleId: input.scheduleId }, createdAt: now(), sentAt: now(),
    };
    team.db.insert('messages', req);
    const result = this.storeReadResult(req, input.text);
    team.emit({ type: 'gateway.read_done', projectId: req.projectId, actor: SYSTEM, summary: `Наблюдение «${input.title}» для ${agent.alias}: ${input.what}`, payload: { messageId: req.id, resultId: result.id, scheduleId: input.scheduleId } });
    return result;
  }

  private threadFor(decisionId: string | null, personaId: string): string | null {
    if (!decisionId) return null;
    return this.team.db.one<Message>('messages', 'decision_id = ? AND persona_id = ? AND thread_id IS NOT NULL', decisionId, personaId)?.threadId ?? null;
  }

  /**
   * Whether a file may go out with a message, checked before anything is stored. Only into a thread that exists: the
   * channel shares the file with the text in it and cannot start a conversation with a file (a direct message is
   * addressed to a person, not to a conversation, and the new message's thread could not be learnt to hear answers).
   */
  private attachmentFor(file: string, channelName: string, threadId: string | null): { path: string; size: number } {
    const a = checkAttachment(file);
    if (!a.size) throw new TeamError(`вложение: файл ${file} пуст`);
    if (!threadId) throw new TeamError('вложение: файл можно отправить только в существующий тред (reply_to или тред этого решения); новый разговор с файла не начинают. Сначала напиши без файла, а файл пришли ответом в тот же тред');
    if (!this.channels.get(channelName)?.sendFile) throw new TeamError(`вложение: в канале «${channelName}» файлы не отправить`);
    if (channelName === 'slack' && !SLACK_FILE_THREAD.test(threadId)) throw new TeamError('вложение: у этого треда неизвестен разговор Slack, файл в него не отправить');
    return a;
  }

  /** Past the contact check: either wait for the owner or go out. */
  private async advance(id: string) {
    const m = this.message(id);
    // a file leaves only with the owner's look at it, whatever the rules for tracker writes say; so does a message from his own account.
    // Through the hand (`table`) a text to people always passes the owner: the guard's decision point says so, lifted rules aside
    if (this.peopleAskOwner(m) || this.requiresApproval(m.kind, m.personaId) || (m.action?.type === 'tracker_update' && m.action.attachment) || m.attachment || this.channels.get(m.channel)?.asOwner) {
      if (m.status !== 'pending_approval') this.team.db.update('messages', m.id, { status: 'pending_approval' });
      this.team.emit({ type: 'gateway.approval_needed', projectId: m.projectId, actor: SYSTEM, decisionId: m.decisionId, taskId: m.taskId, summary: 'Сообщение ждёт одобрения владельца', payload: { messageId: m.id } });
      return;
    }
    await this.deliver(m.id, m.draftText, false);
  }

  /** Whether the guard's decision point sends this text to people to the owner: in `table` with the hand, always. */
  private peopleAskOwner(m: Message): boolean {
    if (!this.handFor()) return false;
    const agent = m.agentId ? this.team.db.get<Agent>('agents', m.agentId) : undefined;
    const role = agent ? this.team.db.get<{ name: string }>('roles', agent.roleId)?.name ?? '' : '';
    const call = { kind: 'people' as const, messageId: m.id };
    return decide({ agentId: m.agentId ?? '', role, projectId: m.projectId, taskId: m.taskId, mode: 'table', klass: 'ext.send', call, hash: callHash(call, []) }, { table: this.team.guardTable, grants: this.team.guardGrants }).action === 'ask_owner';
  }

  /** The owner lets a message out, possibly edited. The edit can be kept as a style lesson of the chosen scope. */
  async approve(id: string, input: { text?: string; lesson?: { scope: StyleLesson['scope']; text?: string } } = {}): Promise<Message> {
    const m = this.message(id);
    if (m.status !== 'pending_approval') throw new TeamError(`сообщение в статусе ${m.status}`, 409);
    if (this.sending.has(m.id)) throw new TeamError('сообщение уже отправляется: дождись результата', 409);
    const text = (input.text ?? m.draftText).trim();
    const edited = text !== m.draftText.trim();
    if (input.lesson && (edited || input.lesson.text)) {
      const agent = m.agentId ? this.team.agent(m.agentId) : null;
      const scopeId = input.lesson.scope === 'persona' ? m.personaId : input.lesson.scope === 'role' ? agent?.roleId ?? null : null;
      if (input.lesson.scope === 'all' || scopeId) this.addLesson({ scope: input.lesson.scope, scopeId, text: input.lesson.text?.trim() || 'Пиши так, как в исправленном варианте (см. пример «было → стало»).', source: 'edit', before: edited ? m.draftText : null, after: edited ? text : null });
    }
    this.team.db.update('messages', m.id, { edited });
    this.team.emit({ type: 'gateway.approved', projectId: m.projectId, actor: OWNER, decisionId: m.decisionId, taskId: m.taskId, summary: edited ? 'Владелец поправил и одобрил сообщение' : 'Владелец одобрил сообщение без правок', payload: { messageId: m.id, edited } });
    let sent: Message;
    try { sent = await this.deliver(m.id, text, true); } catch (e) {
      // the owner's yes stands, the message stays waiting: the failure is told where everyone looks, not only to whoever pressed
      if (!(e instanceof TeamError && e.status === 409)) this.team.emit({ type: 'gateway.error', projectId: m.projectId, actor: SYSTEM, decisionId: m.decisionId, taskId: m.taskId, summary: `Одобренное сообщение не ушло: ${e instanceof Error ? e.message : String(e)}`, payload: { messageId: m.id } });
      throw e;
    }
    // it left after the agent's turn was over: the agent goes on from here (a read wakes it with what was read)
    if (m.agentId && m.kind !== 'read' && m.kind !== 'outside_call' && sent.status === 'sent') this.team.wake(m.agentId, 'message_sent', { messageId: m.id });
    return sent;
  }

  reject(id: string, reason: string, lessonScope?: StyleLesson['scope']): Message {
    const m = this.message(id);
    if (m.status === 'sent') throw new TeamError('сообщение уже отправлено', 409);
    this.team.db.update('messages', m.id, { status: 'rejected', rejectReason: reason });
    this.team.emit({ type: 'gateway.rejected', projectId: m.projectId, actor: OWNER, decisionId: m.decisionId, taskId: m.taskId, summary: `Сообщение отклонено: ${reason}`, payload: { messageId: m.id } });
    if (lessonScope && m.agentId) {
      const scopeId = lessonScope === 'persona' ? m.personaId : lessonScope === 'role' ? this.team.agent(m.agentId).roleId : null;
      if (lessonScope === 'all' || scopeId) this.addLesson({ scope: lessonScope, scopeId, text: reason, source: 'reject', before: m.draftText });
    }
    if (m.agentId) this.team.wake(m.agentId, 'message_rejected', { messageId: m.id });
    return this.message(m.id);
  }

  /**
   * A question that went out is not waited on any more: the person answered some other way, or it no longer matters.
   * Its author or the project's PM says so; the message stays as it was, only nobody waits for the answer.
   */
  settle(id: string, agentId: string, why: string): Message {
    const m = this.message(id);
    if (m.agentId !== agentId && this.team.pm(m.projectId)?.id !== agentId) throw new TeamError(`сообщение ${id} писал не ты`);
    if (m.direction !== 'out' || m.status !== 'sent') throw new TeamError(m.status === 'pending_approval' || m.status === 'pending_contact' ? `сообщение ${id} ещё не отправлено: его снимают через message_withdraw` : `сообщение ${id} не отправленный вопрос`, 409);
    if (m.settled) return m;
    this.team.db.update('messages', m.id, { settled: why });
    this.team.emit({ type: 'gateway.settled', projectId: m.projectId, actor: { kind: 'agent', id: agentId }, decisionId: m.decisionId, taskId: m.taskId, summary: `${this.team.agent(agentId).alias}: ответа на сообщение ${m.personaId ? `для ${this.team.persona(m.personaId).name} ` : ''}больше не ждём, ${why}`, payload: { messageId: m.id } });
    return this.message(m.id);
  }

  /** The agent takes back its own message that has not gone out: the question is gone or already answered. */
  withdraw(id: string, agentId: string, why: string): Message {
    const m = this.message(id);
    if (m.agentId !== agentId) throw new TeamError(`сообщение ${id} писал не ты`);
    if (m.status !== 'pending_approval' && m.status !== 'pending_contact') throw new TeamError(`сообщение ${id} уже ${MSG_DONE[m.status] ?? m.status}`, 409);
    if (this.sending.has(m.id)) throw new TeamError('сообщение уже отправляется', 409);
    this.team.db.update('messages', m.id, { status: 'rejected', rejectReason: `Снято автором: ${why}` });
    this.team.emit({ type: 'gateway.rejected', projectId: m.projectId, actor: { kind: 'agent', id: agentId }, decisionId: m.decisionId, taskId: m.taskId, summary: `${this.team.agent(agentId).alias}: своё сообщение снято, ${why}`, payload: { messageId: m.id, withdrawn: true } });
    return this.message(m.id);
  }

  /** Messages on their way out: a delivery takes seconds, and a second approval in that time must not send the text again. */
  private sending = new Set<string>();
  /** `approved`: the owner let this message out now (not a rule that lifted his look). */
  private async deliver(id: string, text: string, approved: boolean): Promise<Message> {
    if (this.sending.has(id)) throw new TeamError('сообщение уже отправляется: дождись результата', 409);
    this.sending.add(id);
    try { return await this.deliverOnce(id, text, approved); } finally { this.sending.delete(id); }
  }
  private async deliverOnce(id: string, text: string, approved: boolean): Promise<Message> {
    const { team } = this; const m = this.message(id);
    // a standing read: the watcher takes what is there now as its start and comes on; nothing is read for the agent now
    if (m.kind === 'read' && m.action?.type === 'watch') {
      await team.schedules.approveWatch(m.action.scheduleId);
      team.db.update('messages', m.id, { status: 'sent', finalText: m.draftText, threadId: m.id, sentAt: now() });
      return this.message(m.id);
    }
    if (m.kind === 'read') { await this.performRead(m.id, text, true); return this.message(m.id); }
    if (m.kind === 'outside_call') { await this.performOutsideCall(m); return this.message(m.id); }
    const agent = m.agentId ? team.agent(m.agentId) : null;
    const mode = m.projectId ? team.project(m.projectId).signature : 'full';
    const sign = (body: string) => (!agent || mode === 'none' ? body : `[${mode === 'role' ? '' : `${agent.alias} · `}${team.role(agent.roleId).title}] ${body}`);
    const signed = sign(text);
    let externalId: string | null = null; let threadId = m.threadId; let noEcho = false;
    if (m.action?.type === 'tracker_update') {
      await this.tracker.update(m.action.key, { status: m.action.status, comment: m.action.comment ? sign(m.action.comment) : undefined, author: agent?.alias, attachment: m.action.attachment });
    } else if (m.action?.type === 'tracker_create') {
      // the owner may have corrected the title or the description in the card: his text is what goes out
      const a = m.action; const title = /^Заголовок: (.+)$/m.exec(text)?.[1]?.trim() || a.title; const description = text.split(/^Описание:\n/m)[1]?.trim() ?? a.description;
      const made = await this.tracker.open({ project: a.project, type: a.issueType, title, description: sign(description), labels: a.labels, components: a.components });
      externalId = made.key; threadId = made.key;
    } else if (m.action?.type === 'thread_reply') {
      const channel = this.slackOut(m, approved);
      if (!channel) throw new TeamError('канал Slack не подключён');
      const r = m.attachment ? await this.sendFile(m, channel, signed) : await channel.send({ to: m.action.conversation, text: signed, threadId: m.threadId });
      team.db.update('messages', m.id, { status: 'sent', finalText: signed, externalId: r.externalId, sentAt: now() });
      team.emit({ type: 'gateway.sent', projectId: m.projectId, actor: agent ? { kind: 'agent', id: agent.id } : SYSTEM, taskId: m.taskId, summary: `Ответ в тред канала ${m.action.conversation} отправлен${m.attachment ? ` с файлом ${path.basename(m.attachment.path)}` : ''}`, payload: { messageId: m.id, kind: m.kind } });
      if (m.attachment && !r.externalId) this.unheard(m);
      return this.message(m.id);
    } else if (m.action?.type === 'reaction') {
      const channel = this.slackOut(m, approved);
      if (!channel?.react) throw new TeamError('канал Slack не подключён');
      await channel.react(m.action.conversation, m.action.ts, m.action.emoji);
      team.db.update('messages', m.id, { status: 'sent', finalText: m.draftText, sentAt: now() });
      team.emit({ type: 'gateway.sent', projectId: m.projectId, actor: agent ? { kind: 'agent', id: agent.id } : SYSTEM, taskId: m.taskId, summary: `Реакция ${m.draftText} поставлена в канале ${m.action.conversation}`, payload: { messageId: m.id, kind: m.kind } });
      return this.message(m.id);
    } else if (m.action?.type === 'review_request') {
      const channel = this.slackOut(m, approved);
      if (!channel) throw new TeamError('канал Slack не подключён');
      const r = await channel.send({ to: m.action.conversation, text: m.draftText, threadId: null });
      team.db.update('messages', m.id, { status: 'sent', finalText: m.draftText, externalId: r.externalId, threadId: r.threadId, sentAt: now() });
      team.emit({ type: 'gateway.sent', projectId: m.projectId, actor: agent ? { kind: 'agent', id: agent.id } : SYSTEM, summary: `PR объявлен в канале ревью: ${m.action.prUrl}`, payload: { messageId: m.id, kind: m.kind } });
      return this.message(m.id);
    } else if (m.action?.type === 'review_mark') {
      // the owner's own status in the owner's own words: no agent's name in front of it, and the text is not edited on the way
      const channel = this.slackOut(m, approved);
      if (!channel?.react) throw new TeamError('канал Slack не подключён');
      const r = await channel.send({ to: m.action.conversation, text: m.draftText, threadId: m.threadId });
      await channel.react(m.action.conversation, m.action.ts, m.action.emoji);
      externalId = r.externalId;
      team.db.update('messages', m.id, { status: 'sent', finalText: m.draftText, externalId, sentAt: now() });
      team.emit({ type: 'gateway.sent', projectId: m.projectId, actor: agent ? { kind: 'agent', id: agent.id } : SYSTEM, summary: `Отметка ревью поставлена: ${m.action.prUrl} — ${m.draftText}`, payload: { messageId: m.id, kind: m.kind } });
      return this.message(m.id);
    } else {
      const persona = team.persona(m.personaId!);
      const channel = m.channel === 'slack' ? this.slackOut(m, approved) : this.channels.get(m.channel);
      if (!channel) throw new TeamError(`канал «${m.channel}» не подключён`);
      // in a channel the person is mentioned, so it reaches them and everyone there sees it
      const inChannel = m.action?.type === 'channel_post';
      const mention = inChannel && /^[UW][A-Z0-9]{6,}$/.test(persona.address) ? `<@${persona.address}> ` : '';
      if (m.attachment) {
        externalId = (await this.sendFile(m, channel, mention + signed)).externalId;
      } else {
        const r = await channel.send({ to: m.action?.type === 'channel_post' ? m.action.conversation : persona.address || persona.name, text: mention + signed, threadId: m.threadId, ...(m.replyToExternal ? { replyTo: m.replyToExternal } : {}) });
        externalId = r.externalId; threadId = r.threadId;
        noEcho = !!m.replyToExternal && r.replyTo !== m.replyToExternal;
      }
    }
    team.db.update('messages', m.id, { status: 'sent', finalText: signed, externalId, threadId, sentAt: now() });
    team.emit({ type: 'gateway.sent', projectId: m.projectId, actor: agent ? { kind: 'agent', id: agent.id } : SYSTEM, decisionId: m.decisionId, taskId: m.taskId, summary: m.action?.type === 'tracker_update' ? `В трекер ${m.action.key}: ${m.draftText.replace(/\n/g, '; ')}` : m.action?.type === 'tracker_create' ? `В трекере создана задача ${externalId}: ${m.action.title}` : `Отправлено ${agent?.alias ?? ''} → ${m.action?.type === 'channel_post' ? `канал ${m.action.conversation}, ` : ''}${team.persona(m.personaId!).name}`, payload: { messageId: m.id, channel: m.channel } });
    if (m.attachment && !externalId) this.unheard(m);
    if (noEcho) this.unreplied(m);
    const sent = this.message(m.id);
    void this.maybeSubstitute(sent).catch((e) => team.emit({ type: 'gateway.error', projectId: m.projectId, actor: SYSTEM, summary: `ИИ-подмена не ответила: ${e instanceof Error ? e.message : String(e)}` }));
    return sent;
  }

  /**
   * Shares the message's file with the text in its thread. The file must be the one the owner saw: still there and of
   * the size he approved. If not, nothing goes out: the message is turned down and its author learns why.
   */
  private async sendFile(m: Message, channel: Channel, text: string): Promise<{ externalId: string | null }> {
    const a = m.attachment!;
    if (!channel.sendFile || !m.threadId) throw new TeamError(`вложение: в канале «${channel.name}» файлы не отправить`);
    let problem: string | null = null;
    try { const cur = checkAttachment(a.path); if (cur.size !== a.size) problem = `файл ${a.path} изменился после одобрения: был ${a.size} байт, стал ${cur.size}`; } catch (e) { problem = e instanceof Error ? e.message : String(e); }
    if (problem) {
      const reason = `Не отправлено: ${problem}. Владелец одобрял другой файл; если он нужен, отправь сообщение заново.`;
      this.team.db.update('messages', m.id, { status: 'rejected', rejectReason: reason });
      this.team.emit({ type: 'gateway.error', projectId: m.projectId, actor: SYSTEM, decisionId: m.decisionId, taskId: m.taskId, summary: `Сообщение с файлом не отправлено: ${problem}`, payload: { messageId: m.id } });
      if (m.agentId) this.team.wake(m.agentId, 'message_rejected', { messageId: m.id });
      throw new TeamError(`не отправлено: ${problem}`, 409);
    }
    return channel.sendFile({ threadId: m.threadId, text, file: a.path });
  }
  /** A file went out, but the channel could not tell which message it is: answers after it are not heard by themselves. */
  private unheard(m: Message) {
    this.team.emit({ type: 'gateway.error', projectId: m.projectId, actor: SYSTEM, decisionId: m.decisionId, taskId: m.taskId, summary: 'Файл отправлен в тред, но канал не сообщил метку сообщения: ответы в этом треде сами не подхватятся, проверь тред вручную', payload: { messageId: m.id } });
  }

  /**
   * The message went out, but the channel did not confirm it answers the Telegram message it was meant to. It most likely
   * reached the person, so it stays sent (approving it again would send a second copy); the owner is told to look.
   */
  private unreplied(m: Message) {
    this.team.emit({ type: 'gateway.error', projectId: m.projectId, actor: SYSTEM, decisionId: m.decisionId, taskId: m.taskId, summary: `Сообщение отправлено, но канал не подтвердил, что оно ушло ответом на сообщение ${m.replyToExternal}: возможно, оно ушло без ответа, проверь переписку`, payload: { messageId: m.id } });
  }

  /** The persona's AI stand-in answers instead of the human, for the classes the owner allowed. */
  private async maybeSubstitute(m: Message) {
    if (!m.personaId || !m.decisionId || !this.substitute) return;
    const persona = this.team.persona(m.personaId); const d = this.team.decisions.get(m.decisionId);
    if (!persona.substituteOn || !persona.substituteClasses.includes(d.klass) || !d.reversible) return;
    const reply = await this.substitute(persona, m.finalText ?? m.draftText, d);
    this.receive({ threadId: m.threadId!, text: reply, bySubstitute: true });
  }

  // ------------------------------------------------------------------ incoming
  /** Something arrived from outside. It is matched to its thread and passed on as data. */
  receive(input: { threadId?: string; replyTo?: string; text: string; bySubstitute?: boolean; externalId?: string | null; author?: string; authorId?: string }): Message {
    const { team } = this;
    const origin = input.replyTo ? this.message(input.replyTo) : team.db.one<Message>('messages', "thread_id = ? AND direction = 'out' ORDER BY created_at DESC", input.threadId ?? '');
    // a person's own conversation, or a thread of a channel the team answered in, where anyone may write back
    if (!origin || (!origin.personaId && origin.kind !== 'thread_reply')) throw new TeamError('не нашёл, на какое сообщение это ответ', 404);
    const addressee = origin.personaId ? team.persona(origin.personaId) : null;
    // under a message in a channel anyone may answer: the word is the writer's, not the addressee's
    const persona = addressee && (!input.authorId || addressee.address === input.authorId) ? addressee
      : input.authorId ? team.db.one<Persona>('personas', 'channel = ? AND address = ?', origin.channel, input.authorId) ?? null : null;
    const author = persona?.name ?? (input.author?.trim() || 'участник треда');
    const m: Message = {
      id: newId('m'), projectId: origin.projectId, direction: 'in', channel: origin.channel, agentId: origin.agentId, personaId: persona?.id ?? null, kind: origin.kind,
      threadId: origin.threadId, decisionId: origin.decisionId, taskId: origin.taskId, draftText: input.text, finalText: input.text, status: 'received', edited: false,
      violations: [], externalId: input.externalId ?? null, rejectReason: null, action: null, createdAt: now(), sentAt: null, author,
    };
    team.db.insert('messages', m);
    team.emit({ type: 'gateway.received', projectId: m.projectId, actor: persona ? { kind: 'persona', id: persona.id } : SYSTEM, decisionId: m.decisionId, taskId: m.taskId, summary: `Ответ от ${author}${persona ? '' : ' в треде'}${input.bySubstitute ? ' (ИИ-подмена)' : ''}: ${input.text.slice(0, 140)}`, payload: { messageId: m.id, bySubstitute: !!input.bySubstitute } });
    if (m.decisionId) {
      const d = team.decisions.get(m.decisionId);
      if (persona && d.status === 'awaiting' && d.decider?.kind === 'persona' && d.decider.id === persona.id) {
        const parsed = this.parseChoice(d, input.text);
        if (parsed) { team.decisions.resolve(d.id, parsed.chosen, { kind: 'persona', id: persona.id }, parsed.comment, { bySubstitute: input.bySubstitute }); return m; }
        team.emit({ type: 'decision.reply_unparsed', projectId: m.projectId, actor: SYSTEM, decisionId: d.id, summary: `Ответ ${persona.name} не содержит однозначного выбора варианта`, payload: { messageId: m.id } });
      }
    }
    if (m.agentId && persona?.handoff && !input.bySubstitute) {
      // someone doing handed-over work writes as they go: it is passed on together once they fall quiet (handoffPauses).
      // What came from them before the card was marked so was passed on already, one message at a time.
      const key = `handoff.${m.threadId}`;
      if (team.db.setting(key) == null) {
        const before = team.db.query<{ at: string | null }>("SELECT MAX(created_at) at FROM messages WHERE thread_id = ? AND direction = 'in' AND id != ?", m.threadId, m.id)[0]?.at;
        team.db.setSetting(key, before ?? '');
      }
    } else if (m.agentId) team.wake(m.agentId, 'message_reply', { messageId: m.id });
    return m;
  }

  /**
   * The people the team handed work to who have been quiet long enough since their last message: what they wrote since
   * it was last passed on goes to the agent in one wake. Returns how many such wakes there were.
   */
  handoffPauses(nowMs = Date.now()): number {
    const { team } = this; let woken = 0;
    const since = new Date(nowMs - 14 * 86_400_000).toISOString();
    const got = team.db.query<{ id: string }>("SELECT m.id FROM messages m JOIN personas p ON p.id = m.persona_id WHERE m.direction = 'in' AND p.handoff = 1 AND m.agent_id IS NOT NULL AND m.created_at > ? ORDER BY m.created_at", since)
      .map((r) => this.message(r.id));
    const byThread = new Map<string, Message[]>();
    for (const m of got) byThread.set(m.threadId!, [...(byThread.get(m.threadId!) ?? []), m]);
    for (const [threadId, list] of byThread) {
      const key = `handoff.${threadId}`; const passed = team.db.setting(key) ?? '';
      const fresh = list.filter((m) => m.createdAt > passed);
      const last = fresh.at(-1);
      if (!last || nowMs - Date.parse(last.createdAt) < this.handoffQuietMs) continue;
      team.wake(last.agentId!, 'handoff_pause', { personaId: last.personaId, messageIds: fresh.map((m) => m.id) });
      team.db.setSetting(key, last.createdAt); woken++;
    }
    return woken;
  }

  private polling = false;
  /**
   * Asks the channels that can tell what was answered in the threads still waiting for an answer: those where the last
   * word is the team's, written to a person or into a channel's thread. Whatever the gateway did not send itself is
   * taken as an answer. Returns how many arrived.
   */
  private watching = false;
  /**
   * What people wrote to the owner in Slack since the last look: in threads he took part in and in his direct
   * conversations. Goes to the PM of every project that asked for it; the PM decides what concerns the project.
   * Only within the watch hours. The first look only marks where to start from.
   */
  async pollOwner(at = new Date(), hours = process.env.AYA_OWNER_WATCH_HOURS ?? '09:00-24:00'): Promise<number> {
    if (this.watching || !inWatchHours(hours, at)) return 0;
    const projects = this.team.db.all<Project>('projects', "status = 'active' AND watch_owner_slack = 1");
    const channel = [...this.channels.values()].find((c) => c.ownerConversations);
    if (!projects.length || !channel) return 0;
    this.watching = true;
    try {
      const nowSec = Math.floor(at.getTime() / 1000);
      const last = this.team.db.setting('owner_watch.after');
      if (!last) { this.team.db.setSetting('owner_watch.after', String(nowSec)); return 0; }
      // search is indexed with a delay: look a little back and drop what was already passed on
      const seen = new Set<string>(JSON.parse(this.team.db.setting('owner_watch.seen') ?? '[]') as string[]);
      const from = this.team.db.setting('owner_watch.from') ?? String(Number(last) - 600);
      const r = await channel.ownerConversations!(from, this.team.db.setting('owner_watch.self'));
      if (!r.self) throw new Error('не удалось узнать, какой аккаунт Slack принадлежит владельцу');
      this.team.db.setSetting('owner_watch.self', r.self);
      const known = (ts: string) => seen.has(ts) || !!this.team.db.one<Message>('messages', 'external_id = ?', ts);
      const fresh = r.items.filter((m) => m.text.trim() && m.authorId !== r.self && !known(m.ts));
      for (const m of r.items) seen.add(m.ts);
      const newest = r.items.reduce((a, m) => Math.max(a, Math.floor(Number(m.ts))), Number(last));
      this.team.db.setSetting('owner_watch.after', String(Math.min(newest, nowSec)));
      // a full page is read oldest first: the rest comes after its newest message. Looking back from there again would
      // return the same page forever when ten minutes hold more messages than a page
      const top = r.items.reduce((a, m) => Math.max(a, Math.floor(Number(m.ts))), 0);
      this.team.db.setSetting('owner_watch.from', String(r.full ? Math.max(top, Number(from) + 1) : Math.min(newest, nowSec) - 600));
      this.team.db.setSetting('owner_watch.seen', JSON.stringify([...seen].sort((a, b) => Number(b) - Number(a)).slice(0, 300)));
      if (!fresh.length) return 0;
      // who wrote is not known to the team as a rule: still, a known person is named as the team knows them
      const items = fresh.map((m) => ({ ...m, author: this.team.db.one<Persona>('personas', 'channel = ? AND address = ?', channel.name, m.authorId)?.name ?? m.author }));
      for (const p of projects) {
        const pm = this.team.pm(p.id); if (!pm) continue;
        this.team.wake(pm.id, 'owner_slack', { items }, `oslack:${items[items.length - 1]!.ts}`);
      }
      this.team.emit({ type: 'gateway.owner_slack', actor: SYSTEM, summary: `Владельцу в Slack написали: ${[...new Set(items.map((m) => m.author))].join(', ')} (${items.length})`, payload: { count: items.length } });
      return items.length;
    } catch (e) {
      this.team.emit({ type: 'gateway.error', actor: SYSTEM, summary: `Не удалось проверить Slack владельца: ${e instanceof Error ? e.message : String(e)}` });
      return 0;
    } finally { this.watching = false; }
  }

  async pollReplies(maxAgeDays = 14): Promise<number> {
    if (this.polling) return 0;
    this.polling = true; let got = 0;
    try {
      const since = new Date(Date.now() - maxAgeDays * 86_400_000).toISOString();
      for (const [name, channel] of this.channels) {
        if (!channel.replies) continue;
        const sent = this.team.db.all<Message>('messages', "channel = ? AND direction = 'out' AND status = 'sent' AND (persona_id IS NOT NULL OR kind = 'thread_reply') AND thread_id IS NOT NULL AND sent_at > ? ORDER BY created_at", name, since);
        const threads = new Map<string, { after: string; known: Set<string> }>();
        for (const threadId of new Set(sent.map((m) => m.threadId!))) {
          const all = this.team.db.all<Message>('messages', 'thread_id = ? AND channel = ? ORDER BY created_at', threadId, name);
          // answered, and the team has not written since; someone doing handed-over work goes on writing, so they are still heard
          const handoff = all.some((m) => m.personaId && this.team.db.get<Persona>('personas', m.personaId)?.handoff);
          if (all[all.length - 1]!.direction !== 'out' && !handoff) continue;
          // the channel could not say which message the team's last sent one is (a file whose ts is unknown): nothing to
          // count answers from. Messages still waiting, turned down or blocked never had an id and do not count here.
          const lastSent = all.filter((m) => m.direction === 'out' && m.status === 'sent').at(-1);
          if (lastSent && !lastSent.externalId) continue;
          const ids = all.map((m) => m.externalId).filter((x): x is string => !!x);
          if (ids.length) threads.set(threadId, { after: ids.reduce((a, b) => (Number(b) > Number(a) ? b : a)), known: new Set(ids) });
        }
        if (!threads.size) continue;
        let replies;
        try { replies = await channel.replies([...threads].map(([threadId, t]) => ({ threadId, after: t.after }))); } catch (e) {
          this.team.emit({ type: 'gateway.error', actor: SYSTEM, summary: `Не удалось проверить ответы в канале «${name}»: ${e instanceof Error ? e.message : String(e)}` });
          continue;
        }
        for (const r of replies.sort((a, b) => Number(a.ts) - Number(b.ts))) {
          const t = threads.get(r.threadId); if (!t || t.known.has(r.ts) || !r.text.trim()) continue;
          if (r.fromSender) continue;   // the owner wrote there by hand: that is not the other side answering
          t.known.add(r.ts); this.receive({ threadId: r.threadId, text: r.text, externalId: r.ts, author: r.author, authorId: r.authorId }); got++;
        }
      }
      this.handoffPauses();
    } finally { this.polling = false; }
    return got;
  }

  /** A structured answer names an option first: "Вариант B. Комментарий…" or just "B — …". */
  parseChoice(d: Decision, text: string): { chosen: string; comment: string } | null {
    const t = text.trim();
    const m = /^(?:вариант|option|выбор|выбираю|ответ)?\s*[:\-—]?\s*[«"']?([\p{L}\p{N}_-]+)[»"']?[\s.:,;—-]*([\s\S]*)$/iu.exec(t);
    if (m) { const hit = d.options.find((o) => o.key.toLowerCase() === m[1]!.toLowerCase()); if (hit) return { chosen: hit.key, comment: m[2]!.trim() }; }
    const byLabel = d.options.filter((o) => t.toLowerCase().includes(o.label.toLowerCase()));
    if (byLabel.length === 1) return { chosen: byLabel[0]!.key, comment: t };
    return null;
  }

  /** Share of messages that went out unedited, per kind: the basis for lifting mandatory approval. */
  stats(projectId?: string) {
    const rows = this.team.db.query<{ kind: string; sent: number; edited: number; rejected: number; blocked: number }>(
      `SELECT kind, SUM(status = 'sent') sent, SUM(status = 'sent' AND edited = 1) edited, SUM(status = 'rejected') rejected, SUM(status = 'blocked') blocked
       FROM messages WHERE direction = 'out' ${projectId ? 'AND project_id = ?' : ''} GROUP BY kind`, ...(projectId ? [projectId] : []));
    return rows.map((r) => ({ ...r, unedited: r.sent ? (r.sent - r.edited) / r.sent : null, requireApproval: this.requiresApproval(r.kind as MessageKind, '*') }));
  }
}
