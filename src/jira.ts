import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TrackerIssue } from './types.js';
import type { Tracker, TrackerHit } from './gateway.js';
import { TeamError } from './team.js';

/**
 * The company tracker for real: Jira Cloud over its REST API with the owner's API token. Plain code, no model in it.
 * Agents never hold it: reads come through the team tools, writes through the gateway's approval and log.
 */
const KEY = /^[A-Z][A-Z0-9]*-\d+$/;
const MAX_LIST = 100;
/** The sprint field of Jira Software, found by its type; each call of the sprint lookup waits this long at most. */
const SPRINT_FIELD = 'com.pyxis.greenhopper.jira:gh-sprint';
const SPRINT_TIMEOUT_MS = 5_000;

type Fetch = typeof fetch;
interface Adf { type?: string; text?: string; content?: Adf[]; attrs?: Record<string, unknown> }

/** Atlassian's document format as plain text: enough for an agent to read a description or a comment. */
export function adfToText(node: Adf | string | null | undefined): string {
  if (!node) return '';
  if (typeof node === 'string') return node;
  const inner = () => (node.content ?? []).map(adfToText).join('');
  switch (node.type) {
    case 'text': return node.text ?? '';
    case 'hardBreak': return '\n';
    case 'mention': return String(node.attrs?.text ?? '');
    case 'emoji': return String(node.attrs?.shortName ?? '');
    case 'inlineCard': case 'blockCard': return String(node.attrs?.url ?? '');
    case 'paragraph': case 'heading': case 'codeBlock': case 'blockquote': case 'rule': return `${inner()}\n`;
    case 'listItem': return `- ${inner().trim()}\n`;
    case 'tableCell': case 'tableHeader': return `${inner().trim()} | `;
    case 'tableRow': return `${inner().trim()}\n`;
    default: return inner();
  }
}
const textToAdf = (text: string) => ({ type: 'doc', version: 1, content: text.split(/\n{2,}/).map((p) => ({ type: 'paragraph', content: p.split('\n').flatMap((line, i) => [...(i ? [{ type: 'hardBreak' }] : []), ...(line ? [{ type: 'text', text: line }] : [])]) })) });

interface JiraChange { created: string; author?: { displayName?: string }; items?: { field?: string; fromString?: string | null; toString?: string | null }[] }
interface JiraIssue { key: string; changelog?: { histories?: JiraChange[] }; fields: { summary?: string; description?: Adf | null; status?: { name?: string }; project?: { key?: string }; created?: string; updated?: string; comment?: { total?: number; comments?: { created: string; author?: { displayName?: string }; body?: Adf }[] } } }

export class JiraTracker implements Tracker {
  private auth: string; private base: string;
  constructor(opts: { baseUrl: string; email: string; token: string }, private fetchFn: Fetch = fetch) {
    this.base = opts.baseUrl.replace(/\/+$/, '');
    this.auth = `Basic ${Buffer.from(`${opts.email}:${opts.token}`).toString('base64')}`;
  }

  /** The Jira account the local sdlc server already uses (its env file): the owner's own token, nothing new to issue. */
  static fromSdlc(home = process.env.SDLC_HOME ?? path.join(os.homedir(), '.sdlc')): JiraTracker {
    const file = path.join(home, 'env');
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const pick = (name: string) => new RegExp(`^(?:export\\s+)?${name}=(.+)$`, 'm').exec(text)?.[1]?.trim().replace(/^["']|["']$/g, '');
    const baseUrl = pick('JIRA_BASE_URL'); const email = pick('JIRA_EMAIL'); const token = pick('JIRA_API_TOKEN');
    if (!baseUrl || !email || !token) throw new Error('sdlc has no Jira account configured (JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN)');
    return new JiraTracker({ baseUrl, email, token });
  }

  private async call<T>(method: string, pathname: string, body?: unknown, english = false, timeoutMs = 30_000): Promise<T | null> {
    const r = await this.fetchFn(`${this.base}${pathname}`, { method, headers: { authorization: this.auth, accept: 'application/json', ...(english ? { 'accept-language': 'en', 'x-force-accept-language': 'true' } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs) });
    if (r.status === 404) return null;
    if (!r.ok) throw new TeamError(`Jira ответила ${r.status}: ${(await r.text()).slice(0, 300)}`);
    return r.status === 204 ? ({} as T) : ((await r.json()) as T);
  }

  private issue(i: JiraIssue): TrackerIssue {
    const f = i.fields;
    return {
      key: i.key, project: f.project?.key ?? i.key.split('-')[0]!, title: f.summary ?? '', description: adfToText(f.description).trim(), status: f.status?.name ?? '',
      comments: (f.comment?.comments ?? []).map((c) => ({ at: c.created, author: c.author?.displayName ?? '', text: adfToText(c.body).trim() })),
      createdAt: f.created ?? '', updatedAt: f.updated ?? '',
      ...(i.changelog ? { statusHistory: (i.changelog.histories ?? []).flatMap((h) => (h.items ?? []).filter((x) => x.field === 'status').map((x) => ({ at: h.created, author: h.author?.displayName ?? '', from: x.fromString ?? '', to: x['toString'] ?? '' }))).sort((a, b) => a.at.localeCompare(b.at)) } : {}),
    };
  }

  async get(key: string): Promise<TrackerIssue | null> {
    if (!KEY.test(key)) throw new TeamError(`«${key}» не похоже на ключ задачи`);
    const i = await this.call<JiraIssue>('GET', `/rest/api/3/issue/${key}?fields=summary,description,status,project,created,updated,comment&expand=changelog`);
    return i ? this.issue(i) : null;
  }

  /** The id of the sprint field of this Jira, or null when it has none: asked once per tracker, an error is not kept. */
  private sprintField: Promise<string | null> | null = null;
  private sprintFieldId(): Promise<string | null> {
    if (!this.sprintField) {
      this.sprintField = this.call<{ id?: string; schema?: { custom?: string } }[]>('GET', '/rest/api/3/field', undefined, false, SPRINT_TIMEOUT_MS)
        .then((list) => (Array.isArray(list) ? list : []).find((f) => f.schema?.custom === SPRINT_FIELD && typeof f.id === 'string')?.id ?? null);
      this.sprintField.catch(() => { this.sprintField = null; });
    }
    return this.sprintField;
  }

  /** When the issue's active sprint ends (the earliest `endDate` if it is in several active ones), or null. */
  async activeSprintEnd(key: string): Promise<string | null> {
    if (!KEY.test(key)) return null;
    const field = await this.sprintFieldId();
    if (!field) return null;
    const i = await this.call<{ fields?: Record<string, unknown> }>('GET', `/rest/api/3/issue/${key}?fields=${encodeURIComponent(field)}`, undefined, false, SPRINT_TIMEOUT_MS);
    const sprints = i?.fields?.[field];
    if (!Array.isArray(sprints)) return null;
    const ends = sprints
      .filter((s): s is { state: string; endDate: string } => !!s && typeof s === 'object' && String((s as { state?: unknown }).state ?? '').toLowerCase() === 'active' && typeof (s as { endDate?: unknown }).endDate === 'string' && !Number.isNaN(Date.parse((s as { endDate: string }).endDate)))
      .map((s) => s.endDate).sort((a, b) => Date.parse(a) - Date.parse(b));
    return ends[0] ?? null;
  }

  /**
   * The open issues of a scope, the most recently changed first. The scope is a project key (`APP`) or any JQL
   * condition (`project = APP AND component = Parent`): a project in the tracker rarely maps to one team's work.
   */
  async list(scope?: string): Promise<TrackerIssue[]> {
    if (!scope?.trim()) throw new TeamError('у проекта не задана область в трекере: ключ проекта или условие JQL');
    const where = /^[A-Z][A-Z0-9]*$/.test(scope.trim()) ? `project = ${scope.trim()}` : `(${scope.trim()})`;
    const r = await this.call<{ issues?: JiraIssue[] }>('POST', '/rest/api/3/search/jql', { jql: `${where} AND statusCategory != Done ORDER BY updated DESC`, maxResults: MAX_LIST, fields: ['summary', 'status', 'project', 'created', 'updated'] });
    return (r?.issues ?? []).map((i) => this.issue(i));
  }

  /**
   * Everything a query finds, closed issues included, page by page, with what a watcher compares between two looks:
   * the status, the moment of the last change and the number of comments. Nothing filters by status here. A query
   * that finds more than `max` issues is an error, never a silently cut list.
   */
  async search(jql: string, max = 1000): Promise<TrackerHit[]> {
    if (!jql.trim()) throw new TeamError('пустой запрос JQL');
    const out: TrackerHit[] = []; let token: string | undefined;
    for (let page = 0; ; page++) {
      const r = await this.call<{ issues?: JiraIssue[]; nextPageToken?: string; isLast?: boolean }>('POST', '/rest/api/3/search/jql', { jql: jql.trim(), maxResults: MAX_LIST, fields: ['summary', 'status', 'updated', 'comment'], ...(token ? { nextPageToken: token } : {}) });
      if (!r) throw new TeamError('Jira не нашла адрес поиска');
      for (const i of r.issues ?? []) out.push({ key: i.key, title: i.fields.summary ?? '', status: i.fields.status?.name ?? '', updatedAt: i.fields.updated ?? '', comments: i.fields.comment?.total ?? i.fields.comment?.comments?.length ?? 0 });
      if (out.length > max) throw new TeamError(`запрос находит больше ${max} задач: сузь его (jql или keys)`);
      token = r.nextPageToken;
      if (r.isLast === true || (r.isLast === undefined && !token)) return out;
      if (!token) throw new TeamError('Jira не дала следующую страницу поиска: выборка прочитана не вся');
      if (page > max / MAX_LIST) throw new TeamError(`запрос находит больше ${max} задач: сузь его (jql или keys)`);
    }
  }

  /** The issue type by its name in English or in the account's language («Task» is «Задача»). */
  private async issueType(project: string, type: string): Promise<{ id: string; name: string }> {
    if (!/^[A-Z][A-Z0-9]*$/.test(project)) throw new TeamError(`«${project}» не похоже на ключ проекта`);
    type T = { id: string; name: string };
    const list = async (english: boolean) => { const r = await this.call<{ issueTypes?: T[]; values?: T[] }>('GET', `/rest/api/3/issue/createmeta/${project}/issuetypes`, undefined, english); return r?.issueTypes ?? r?.values ?? []; };
    const en = await list(true); const local = await list(false); const want = type.trim().toLowerCase();
    const hit = [...en, ...local].find((t) => t.name.toLowerCase() === want);
    if (!hit) throw new TeamError(`в ${project} нет типа задачи «${type}». Есть: ${en.map((t) => t.name).join(', ')}`);
    return hit;
  }

  async requirements(project: string, type: string): Promise<{ required: string[]; components: string[] }> {
    const t = await this.issueType(project, type);
    type F = { fieldId: string; required: boolean; hasDefaultValue?: boolean };
    const r = await this.call<{ fields?: F[]; values?: F[] }>('GET', `/rest/api/3/issue/createmeta/${project}/issuetypes/${t.id}?maxResults=200`);
    const filled = ['summary', 'issuetype', 'project', 'reporter', 'description', 'labels'];
    const required = (r?.fields ?? r?.values ?? []).filter((f) => f.required && !f.hasDefaultValue && !filled.includes(f.fieldId)).map((f) => f.fieldId);
    const components = ((await this.call<{ name: string }[]>('GET', `/rest/api/3/project/${project}/components`)) ?? []).map((c) => c.name);
    return { required, components };
  }

  async open(input: { project: string; type: string; title: string; description: string; labels: string[]; components?: string[] }): Promise<TrackerIssue> {
    const t = await this.issueType(input.project, input.type);
    const r = await this.call<{ key: string }>('POST', '/rest/api/3/issue', { fields: { project: { key: input.project }, issuetype: { id: t.id }, summary: input.title, ...(input.description ? { description: textToAdf(input.description) } : {}), ...(input.labels.length ? { labels: input.labels } : {}), ...(input.components?.length ? { components: input.components.map((name) => ({ name })) } : {}) } });
    if (!r?.key) throw new TeamError(`Jira не создала задачу в ${input.project}`);
    return (await this.get(r.key))!;
  }

  async update(key: string, patch: { status?: string; comment?: string; author?: string; attachment?: string }): Promise<TrackerIssue> {
    if (!KEY.test(key)) throw new TeamError(`«${key}» не похоже на ключ задачи`);
    if (!(await this.get(key))) throw new TeamError(`задача ${key} не найдена в трекере`, 404);
    if (patch.status) {
      const want = patch.status.trim().toLowerCase();
      type Transition = { id: string; name: string; to?: { name?: string } };
      const list = async (english: boolean) => (await this.call<{ transitions?: Transition[] }>('GET', `/rest/api/3/issue/${key}/transitions`, undefined, english))?.transitions ?? [];
      const find = (xs: Transition[]) => xs.find((x) => x.to?.name?.toLowerCase() === want) ?? xs.find((x) => x.name.toLowerCase() === want);
      const t = await list(false);
      // Jira names statuses in the language of the account, people call them by their English names: «In Progress» is «В работе»
      const hit = find(t) ?? find(await list(true));
      if (!hit) throw new TeamError(`в ${key} нет перехода в статус «${patch.status}». Доступны: ${t.map((x) => x.to?.name ?? x.name).join(', ')}`);
      await this.call('POST', `/rest/api/3/issue/${key}/transitions`, { transition: { id: hit.id } });
    }
    if (patch.comment) await this.call('POST', `/rest/api/3/issue/${key}/comment`, { body: textToAdf(patch.comment) });
    if (patch.attachment) {
      const form = new FormData();
      form.append('file', new Blob([fs.readFileSync(patch.attachment)]), path.basename(patch.attachment));
      const r = await this.fetchFn(`${this.base}/rest/api/3/issue/${key}/attachments`, { method: 'POST', headers: { authorization: this.auth, accept: 'application/json', 'x-atlassian-token': 'no-check' }, body: form, signal: AbortSignal.timeout(120_000) });
      if (!r.ok) throw new TeamError(`Jira не приняла вложение: ${r.status} ${(await r.text()).slice(0, 300)}`);
    }
    return (await this.get(key))!;
  }
}
