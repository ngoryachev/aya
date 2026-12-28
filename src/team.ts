import type { Secrets } from './secrets.js';
import fs from 'node:fs';
import path from 'node:path';
import { Db, newId, now } from './db.js';
import { compareNames } from './names.js';
import type { Agent, Decision, Gap, Persona, PersonProposal, Project, Repo, Role, Task, TaskStatus, TeamEvent, Wakeup, IntakeGap } from './types.js';
import { Decisions } from './decisions.js';
import { Gateway } from './gateway.js';
import { ExecutorSync, type Executor } from './executor.js';
import { Schedules } from './schedules.js';
import { Alarms } from './alarms.js';
import { KnowledgeBase } from './knowledge.js';
import { Goals } from './goals.js';
import { GuardTable } from './guard/table.js';
import { GuardHosts } from './guard/hosts.js';
import { GuardGrants } from './guard/grants.js';
import { GuardCards, guardShellAsk } from './guard/cards.js';
import { GuardDigest } from './guard/digest.js';
import type { DecideCtx, GrantLookup, GuardCall } from './guard/decide.js';
import type { Hand } from './hand.js';
import { approvalsAsk, type OwnerAsk } from './approvals.js';
import { MemoryStore } from './memory/store.js';
import { PAUSE_FREE_SQL, Pauses, PauseReview } from './pauses.js';
import { splitJournal } from './memory/journal.js';

export class TeamError extends Error { constructor(message: string, public status = 400) { super(message); } }

export interface Actor { kind: 'agent' | 'owner' | 'persona' | 'system'; id?: string | null }
export const OWNER: Actor = { kind: 'owner' };
export const SYSTEM: Actor = { kind: 'system' };

type EventInput = { type: string; projectId?: string | null; actor: Actor; taskId?: string | null; decisionId?: string | null; summary: string; payload?: Record<string, unknown> };

export interface TeamOptions {
  db: Db;
  executors?: Record<string, Executor>;
  /** Share of fully autonomous (level 3) decisions flagged for a spot check, 0..1. */
  auditRate?: number;
  random?: () => number;
}

/**
 * The team layer: the single place that changes state. Agents reach it through tools, the owner through HTTP,
 * the outside world through the gateway. Every change is written to the event log.
 */
export class Team {
  readonly db: Db;
  /**
   * Sends an escalation to the owner's assistant, who mends aya itself; null: the owner sees it in his inbox.
   */
  escalation: ((text: string) => Promise<void>) | null = null;
  escalationsPerHour = 10;
  /** The owner's keys (bot tokens, secrets of role tool servers); set by the service. */
  secrets: Secrets | null = null;
  /** A key by name: from the owner's keys, else from the service's environment. */
  secret(name: string): string | undefined { return this.secrets ? this.secrets.get(name) : process.env[name]; }
  readonly decisions: Decisions;
  readonly gateway: Gateway;
  readonly exec: ExecutorSync;
  readonly schedules: Schedules;
  readonly alarms: Alarms;
  readonly knowledge: KnowledgeBase;
  readonly goals: Goals;
  /** The guard's class table and the hosts it knows. */
  readonly guardTable: GuardTable;
  readonly guardHosts: GuardHosts;
  /** The owner's grants on stopped commands: issued from the cards, revoked when the task closes. */
  readonly guardGrantStore: GuardGrants;
  /** Permissions the owner already gave, looked up by the guard's decision point (the store above; tests swap it). */
  guardGrants: GrantLookup;
  /** The cards of stopped commands, and the guard's daily digest for the PMs. */
  readonly guardCards: GuardCards;
  readonly guardDigest: GuardDigest;
  /** The connector hand: null where it is not assembled (tests, a service without connectors). */
  hand: Hand | null = null;
  /**
   * How the guard asks the owner at level 1, by the kind of call: a `shell` command opens a guard card (part 4), an
   * `outside_call` becomes a gateway message with the approval card (part 5).
   */
  ownerAsks: Partial<Record<GuardCall['kind'], OwnerAsk>>;
  /** The compressed state of project and agent memory; the journals themselves stay in `memory` of their rows. */
  readonly memory: MemoryStore;
  /** The owner's pauses of tasks and tracker tickets, and their daily review. */
  readonly pauses: Pauses;
  readonly pauseReview: PauseReview;
  readonly auditRate: number;
  readonly random: () => number;
  private listeners = new Set<(e: TeamEvent) => void>();
  private wakeListeners = new Set<(w: Wakeup) => void>();

  constructor(opts: TeamOptions) {
    this.db = opts.db;
    this.auditRate = opts.auditRate ?? 0.2;
    this.random = opts.random ?? Math.random;
    this.pauses = new Pauses(this);
    this.pauseReview = new PauseReview(this);
    this.decisions = new Decisions(this);
    this.gateway = new Gateway(this);
    this.exec = new ExecutorSync(this, opts.executors ?? {});
    this.schedules = new Schedules(this);
    this.alarms = new Alarms(this);
    this.knowledge = new KnowledgeBase(this);
    this.goals = new Goals(this);
    this.guardTable = new GuardTable(this);
    this.guardHosts = new GuardHosts(this);
    this.guardGrantStore = new GuardGrants(this);
    this.guardGrants = this.guardGrantStore;
    this.guardCards = new GuardCards(this);
    this.guardDigest = new GuardDigest(this);
    this.ownerAsks = { shell: guardShellAsk(this), outside_call: approvalsAsk(this) };
    this.memory = new MemoryStore(this);
  }

  // ------------------------------------------------------------------ events
  emit(e: EventInput): TeamEvent {
    const ts = now();
    const r = this.db.run(
      'INSERT INTO events (ts, project_id, type, actor_kind, actor_id, task_id, decision_id, summary, payload) VALUES (?,?,?,?,?,?,?,?,?)',
      ts, e.projectId ?? null, e.type, e.actor.kind, e.actor.id ?? null, e.taskId ?? null, e.decisionId ?? null, e.summary, JSON.stringify(e.payload ?? {}),
    );
    const ev: TeamEvent = { id: Number(r.lastInsertRowid), ts, projectId: e.projectId ?? null, type: e.type, actorKind: e.actor.kind, actorId: e.actor.id ?? null, taskId: e.taskId ?? null, decisionId: e.decisionId ?? null, summary: e.summary, payload: e.payload ?? {} };
    for (const l of this.listeners) { try { l(ev); } catch { /* a broken listener must not break the change */ } }
    return ev;
  }
  onEvent(l: (e: TeamEvent) => void) { this.listeners.add(l); return () => this.listeners.delete(l); }
  events(opts: { since?: number; projectId?: string; limit?: number; taskId?: string; decisionId?: string } = {}): TeamEvent[] {
    const where: string[] = ['id > ?']; const params: (string | number)[] = [opts.since ?? 0];
    if (opts.projectId) { where.push('project_id = ?'); params.push(opts.projectId); }
    if (opts.taskId) { where.push('task_id = ?'); params.push(opts.taskId); }
    if (opts.decisionId) { where.push('decision_id = ?'); params.push(opts.decisionId); }
    const rows = this.db.all<TeamEvent>('events', `${where.join(' AND ')} ORDER BY id DESC LIMIT ${Math.min(opts.limit ?? 200, 2000)}`, ...params);
    return rows.reverse();
  }

  // ------------------------------------------------------------------ lookups
  project(id: string): Project { const p = this.db.get<Project>('projects', id); if (!p) throw new TeamError(`проект ${id} не найден`, 404); return p; }
  agent(id: string): Agent { const a = this.db.get<Agent>('agents', id); if (!a) throw new TeamError(`агент ${id} не найден`, 404); return a; }
  role(id: string): Role { const r = this.db.get<Role>('roles', id); if (!r) throw new TeamError(`роль ${id} не найдена`, 404); return r; }
  persona(id: string): Persona { const p = this.db.get<Persona>('personas', id); if (!p) throw new TeamError(`персона ${id} не найдена`, 404); return p; }
  /** A task with the owner's pause that covers it (a raw row of `tasks` carries none). */
  task(id: string): Task { const t = this.db.get<Task>('tasks', id); if (!t) throw new TeamError(`задача ${id} не найдена`, 404); return this.pauses.overlay(t); }
  agents(projectId: string): Agent[] { return this.db.all<Agent>('agents', 'project_id = ? ORDER BY created_at', projectId); }
  personas(): Persona[] { return this.db.all<Persona>('personas', '1=1 ORDER BY is_owner DESC, name'); }

  personProposals(status?: PersonProposal['status']): PersonProposal[] { return status ? this.db.all<PersonProposal>('person_proposals', 'status = ? ORDER BY created_at', status) : this.db.all<PersonProposal>('person_proposals', '1=1 ORDER BY created_at'); }
  /** The owner's answer to a proposed card. `make` creates the card: it lives in seed.ts, next to the other ways a card appears. */
  decidePerson(id: string, approve: boolean, make: (p: PersonProposal) => Persona): PersonProposal {
    const p = this.db.get<PersonProposal>('person_proposals', id);
    if (!p) throw new TeamError('предложение не найдено', 404);
    if (p.status !== 'proposed') throw new TeamError(`по этому предложению уже решено: ${p.status}`, 409);
    const persona = approve ? make(p) : null;
    this.db.update('person_proposals', p.id, { status: approve ? 'approved' : 'declined', personaId: persona?.id ?? null, decidedAt: now() });
    this.emit({ type: approve ? 'person.approved' : 'person.declined', projectId: p.projectId, actor: OWNER, summary: approve ? `Карточка заведена: ${p.name}` : `Карточку не заводим: ${p.name}`, payload: { proposalId: p.id, personaId: persona?.id ?? null } });
    // the PM goes on with what it wanted the card for, or learns not to count on this person
    this.wake(p.agentId, 'owner_change', { what: approve ? `Владелец одобрил карточку: ${p.name}. Она есть в team_roster. Писать этому человеку можно только после одобрения контакта.` : `Владелец отклонил карточку: ${p.name}. Этого человека не заводим и повторно не предлагаем.` }, `pp:${p.id}`);
    return this.db.get<PersonProposal>('person_proposals', p.id)!;
  }

  /**
   * The PM proposes a card for a person. A card is knowledge, not a permission, yet the owner approves each one:
   * otherwise everybody ever seen in a channel ends up in the list. One person is proposed once, whatever the answer was.
   */
  proposePerson(agentId: string, input: { name: string; address: string; channel?: 'slack' | 'telegram' | null; title: string; expertise: string; why: string; source: string }): { state: 'exists' | 'pending' | 'declined' | 'proposed'; name: string; proposal?: PersonProposal } {
    const agent = this.agent(agentId);
    // the id in the messenger settles it when both sides have one; otherwise the name, written whichever way
    const same = (x: { name: string; address: string }) => (input.address && x.address ? x.address === input.address : compareNames(x.name, input.name) === 'same');
    const card = this.personas().find(same); if (card) return { state: 'exists', name: card.name };
    const before = this.personProposals().filter((x) => x.status !== 'approved').find(same);
    if (before) return { state: before.status === 'declined' ? 'declined' : 'pending', name: before.name };
    const alike = [...this.personas(), ...this.personProposals('proposed')].filter((x) => compareNames(x.name, input.name) !== 'other').map((x) => x.name);
    const p: PersonProposal = { id: newId('pp'), projectId: agent.projectId, agentId, name: input.name.trim(), address: input.address, channel: input.address ? (input.channel ?? 'slack') : null, title: input.title.trim(), expertise: input.expertise.trim(), why: input.why.trim(), source: input.source.trim(), status: 'proposed', personaId: null, createdAt: now(), decidedAt: null, similarTo: alike.length ? [...new Set(alike)].join(', ') : null };
    this.db.insert('person_proposals', p);
    this.emit({ type: 'person.proposed', projectId: p.projectId, actor: { kind: 'agent', id: agentId }, summary: `${agent.alias} предлагает завести карточку: ${p.name}${p.title ? `, ${p.title}` : ''}. Зачем: ${p.why}`, payload: { proposalId: p.id } });
    return { state: 'proposed', name: p.name, proposal: p };
  }
  owner(): Persona | undefined { return this.db.one<Persona>('personas', 'is_owner = 1'); }
  agentByAlias(projectId: string, alias: string): Agent {
    const a = this.agents(projectId).find((x) => x.alias.toLowerCase() === alias.trim().toLowerCase() || x.id === alias);
    if (!a) throw new TeamError(`агент «${alias}» не найден в команде. Список: ${this.agents(projectId).map((x) => x.alias).join(', ')}`);
    return a;
  }
  personaByName(name: string): Persona {
    const n = name.trim().toLowerCase(); const all = this.personas();
    const p = all.find((x) => x.id === name || x.address === name.trim() || x.name.toLowerCase() === n || x.name.toLowerCase().includes(n));
    if (p) return p;
    // the same person is often named in another script ("Olha Sprenchan" in Slack, "Оля Спренчан" here): a matching surname is enough, if only one has it
    const words = (s: string) => latin(s).split(/[^a-z]+/).filter((w) => w.length >= 4);
    const asked = words(name);
    const by = all.filter((x) => words(x.name).some((w) => asked.includes(w)));
    if (by.length === 1) return by[0]!;
    throw new TeamError(`персона «${name}» ${by.length > 1 ? `неоднозначна: ${by.map((x) => x.name).join(', ')}` : 'не найдена'}. Список: ${all.map((x) => x.name).join(', ')}`);
  }
  agentsByRole(projectId: string, roleName: string): Agent[] {
    const role = this.db.one<Role>('roles', 'name = ?', roleName);
    return role ? this.agents(projectId).filter((a) => a.roleId === role.id) : [];
  }
  lead(projectId: string): Agent | undefined { return this.agentsByRole(projectId, 'techlead')[0]; }
  pm(projectId: string): Agent | undefined { return this.agentsByRole(projectId, 'pm')[0]; }
  tester(projectId: string): Agent | undefined { return this.agentsByRole(projectId, 'tester')[0]; }
  actorName(a: Actor): string {
    if (a.kind === 'owner') return 'владелец';
    if (a.kind === 'system') return 'система';
    if (a.kind === 'agent' && a.id) return this.db.get<Agent>('agents', a.id)?.alias ?? a.id;
    if (a.kind === 'persona' && a.id) return this.db.get<Persona>('personas', a.id)?.name ?? a.id;
    return a.kind;
  }

  // ------------------------------------------------------------------ wakeups (an agent's inbox)
  onWake(l: (w: Wakeup) => void) { this.wakeListeners.add(l); return () => this.wakeListeners.delete(l); }
  /** Queue work for an agent. `dedupeKey` collapses repeated notifications of the same kind while one is still queued. */
  wake(agentId: string, reason: string, payload: Record<string, unknown> = {}, dedupeKey?: string): Wakeup | null {
    if (dedupeKey) {
      const dup = this.db.all<Wakeup>('wakeups', "agent_id = ? AND reason = ? AND status = 'queued'", agentId, reason).find((w) => w.payload.dedupeKey === dedupeKey);
      if (dup) return null;
      payload = { ...payload, dedupeKey };
    }
    const w: Wakeup = { id: newId('w'), agentId, reason, payload, status: 'queued', error: null, createdAt: now(), startedAt: null, endedAt: null };
    this.db.insert('wakeups', w);
    for (const l of this.wakeListeners) { try { l(w); } catch { /* ignore */ } }
    return w;
  }

  /**
   * Changes the payload of a notification still queued under this key: news that came while the agent has not got to
   * the previous one is added to it instead of being dropped by the dedupe. False when nothing is queued.
   */
  amendQueuedWake(agentId: string, reason: string, dedupeKey: string, mutate: (payload: Record<string, unknown>) => Record<string, unknown> | null): boolean {
    const w = this.db.all<Wakeup>('wakeups', "agent_id = ? AND reason = ? AND status = 'queued'", agentId, reason).find((x) => x.payload.dedupeKey === dedupeKey);
    if (!w) return false;
    const payload = mutate(w.payload);
    // nothing left to tell: the notification goes, the agent gets no turn for it
    if (!payload) { this.db.update('wakeups', w.id, { status: 'dropped', endedAt: now() }); return true; }
    this.db.update('wakeups', w.id, { payload: { ...payload, dedupeKey } });
    return true;
  }

  // ------------------------------------------------------------------ tasks
  deps(taskId: string): string[] { return this.db.query<{ depends_on: string }>('SELECT depends_on FROM task_deps WHERE task_id = ?', taskId).map((r) => r.depends_on); }
  dependents(taskId: string): string[] { return this.db.query<{ task_id: string }>('SELECT task_id FROM task_deps WHERE depends_on = ?', taskId).map((r) => r.task_id); }
  tasks(projectId: string): Task[] { return this.pauses.overlayAll(projectId, this.db.all<Task>('tasks', 'project_id = ? ORDER BY priority DESC, created_at', projectId)); }
  /** The branches of a project where work is merged before people check it. */
  /** The project's branches merged into after the reviewer approved, as written: `repo:branch` or `branch`. */
  reviewedBranches(projectId: string): string[] {
    const p = this.project(projectId);
    return (p.reviewedBranches ?? '').split(',').map((x) => x.trim()).filter(Boolean).flatMap((e) => e.includes(':') ? [e] : this.repos(p).map((r) => `${r.name}:${e}`));
  }
  integrationBranches(projectId: string): string[] { return (this.project(projectId).integrationBranches ?? '').split(',').map((x) => x.trim()).filter(Boolean); }
  /** Whether a branch is an integration branch of the project: `branch` counts in every repository, `repo:branch` in that one. */
  integrationBranch(projectId: string, repo: string | null, branch: string | null): boolean {
    if (!branch) return false;
    const p = this.project(projectId); const r = repo ?? (this.repos(p).length === 1 ? this.repos(p)[0]!.name : null);
    return this.integrationBranches(projectId).some((e) => { const i = e.indexOf(':'); return i < 0 ? e === branch : e.slice(0, i) === r && e.slice(i + 1) === branch; });
  }
  /** Integration branches already merged into their repository's branch, as `repo:branch`: their time is over. */
  closedBranches(projectId: string): string[] { return (this.db.setting(`closed_branches.${projectId}`) ?? '').split(',').map((x) => x.trim()).filter(Boolean); }
  isClosedBranch(projectId: string, repo: string | null, branch: string | null): boolean { return !!repo && !!branch && this.closedBranches(projectId).includes(`${repo}:${branch}`); }
  /**
   * The owner's rule: an integration branch lives only until it is merged into the repository's branch. After that no
   * work goes into it again under that name: follow-ups get branches of their own and go straight to the repository's branch.
   */
  closeIntegrationBranch(projectId: string, repo: string, branch: string, by: Actor) {
    const p = this.project(projectId); const others = this.repos(p).map((r) => r.name).filter((n) => n !== repo);
    const kept = this.integrationBranches(projectId).flatMap((e) => e === branch ? others.map((o) => `${o}:${branch}`) : e === `${repo}:${branch}` ? [] : [e]);
    this.db.update('projects', p.id, { integrationBranches: kept.join(', ') || null });
    const closed = [...new Set([...this.closedBranches(projectId), `${repo}:${branch}`])];
    this.db.setSetting(`closed_branches.${projectId}`, closed.join(', '));
    this.emit({ type: 'branch.closed', projectId: p.id, actor: by, summary: `Интеграционная ветка ${branch} в ${repo} влита и закрыта: новые правки идут в новых ветках`, payload: { repo, branch } });
  }
  /** The branch a task's work goes to: its own, else its repository's. */
  targetBranch(t: Task): string | null {
    if (t.workBase) return t.workBase;
    const p = this.project(t.projectId); const repos = this.repos(p);
    const r = repos.find((x) => x.name === t.repo) ?? (repos.length === 1 ? repos[0] : undefined);
    return r?.baseBranch ?? null;
  }
  /** Whether finished work of this task goes to a branch merged into once the reviewer approved: the testers check it there later. */
  reviewedBranch(t: Task, branch: string | null = this.targetBranch(t)): boolean {
    if (!branch) return false;
    const p = this.project(t.projectId); const repo = t.repo ?? (this.repos(p).length === 1 ? this.repos(p)[0]!.name : null);
    return (p.reviewedBranches ?? '').split(',').map((x) => x.trim()).filter(Boolean).some((e) => {
      const i = e.indexOf(':'); return i < 0 ? e === branch : e.slice(0, i) === repo && e.slice(i + 1) === branch;
    });
  }
  /** Work the tech lead may merge now: accepted by the testers, finished work that goes to an integration branch, or to a branch merged into after the reviewer's approval. */
  landable(t: Task): boolean {
    // a review of somebody else's pull request has nothing of the team's own to merge
    if (t.executorKind === 'review' || t.merged || !(t.executorRef || t.prUrl) || this.prClosed(t)) return false;
    // a question about this task waits for the owner: the work waits for his answer too
    if (this.ownerAsked(t)) return false;
    return t.status === 'done' || (t.status === 'verify' && (this.integrationBranch(t.projectId, t.repo, t.workBase) || this.reviewedBranch(t)));
  }
  /** An open question about the task that the owner is to answer: one waiting for his classification or for his choice. */
  ownerAsked(t: Task): Decision | undefined {
    return this.db.all<Decision>('decisions', "task_id = ? AND status IN ('candidate','awaiting')", t.id).find((d) => d.status === 'candidate' || d.decider?.kind === 'owner');
  }
  /** The task's pull request was closed without being merged: there is nothing left to merge until it is reopened. */
  prClosed(t: Task): boolean { return t.executorStatus === 'closed' && !t.merged; }
  /** A task can be worked on when everything it depends on is finished (or no longer relevant). */
  isReady(t: Task): boolean {
    if (t.status !== 'open') return false;
    const ok = this.deps(t.id).every((d) => { const s = this.db.get<Task>('tasks', d)?.status; return s === 'done' || s === 'verify' || s === 'obsolete' || s === 'cancelled' || s === undefined; });
    return ok && this.stackBase(t) !== undefined;
  }

  /**
   * Stacked work: a task whose dependency is finished by the executor but not merged yet starts from that dependency's
   * branch instead of waiting for a human to merge. A branch has one base, so with several such dependencies one of
   * them must already contain the others (they form a chain). Returns the task to start from, null when the main
   * branch will do, undefined when the dependencies do not form a chain yet and the task has to wait.
   */
  stackBase(t: Task): Task | null | undefined {
    // not on the main branch yet: finished by the executor, or already accepted by the testers but not merged.
    // A dependency whose pull request was closed unmerged is not a base: its branch is never going to land.
    const pending = this.deps(t.id).map((d) => this.db.get<Task>('tasks', d)).filter((d): d is Task => !!d && !d.merged && !this.prClosed(d) && d.executorKind !== 'review' && (d.status === 'verify' || (d.status === 'done' && !!d.executorRef)));
    if (!pending.length) return null;
    const chain = (x: Task) => { const ids = new Set<string>(); for (let cur: Task | undefined = x, i = 0; cur && i < 50; i++) { ids.add(cur.id); cur = cur.baseTaskId ? this.db.get<Task>('tasks', cur.baseTaskId) : undefined; } return ids; };
    return pending.find((top) => { const ids = chain(top); return pending.every((p) => ids.has(p.id)); });
  }

  createTask(input: { projectId: string; title: string; description?: string; parentId?: string | null; dependsOn?: string[]; assigneeId?: string | null; externalKey?: string | null; externalUrl?: string | null; priority?: number; workBase?: string | null; goalId?: string | null }, by: Actor): Task {
    const p = this.project(input.projectId);
    if (input.parentId) this.task(input.parentId);
    if (input.goalId) this.goals.ofProject(input.goalId, p.id);
    for (const d of input.dependsOn ?? []) this.task(d);
    const t: Task = {
      id: newId('t'), projectId: p.id, parentId: input.parentId ?? null, title: input.title.trim(), description: input.description ?? '',
      status: 'open', assigneeId: null, createdBy: by.kind === 'agent' ? by.id! : by.kind, priority: input.priority ?? 0,
      externalKey: input.externalKey ?? null, externalUrl: input.externalUrl ?? null, intake: null, executorRef: null, executorStatus: null, prUrl: null, repo: null, workBase: input.workBase?.trim() || null,
      obsoleteReason: null, packageId: null, takenOver: false, branch: null, baseTaskId: null, staleBase: false, merged: false, goalId: input.goalId || null, pausedReason: null, executorKind: null, reviewPr: null, reviewOutcome: null, createdAt: now(), updatedAt: now(),
    };
    if (!t.title) throw new TeamError('у задачи должен быть заголовок');
    this.db.insert('tasks', t);
    for (const d of input.dependsOn ?? []) this.db.run('INSERT OR IGNORE INTO task_deps (task_id, depends_on) VALUES (?, ?)', t.id, d);
    this.emit({ type: 'task.created', projectId: p.id, actor: by, taskId: t.id, summary: `Задача «${t.title}»`, payload: { dependsOn: input.dependsOn ?? [], externalKey: t.externalKey } });
    if (input.assigneeId) this.assignTask(t.id, input.assigneeId, by);
    else this.notifyUnassigned(p.id);
    return this.task(t.id);
  }

  /** Tasks that depend on this one may have become workable: tell their assignees, and the lead about the unassigned ones. */
  releaseDependents(taskId: string) {
    const t = this.task(taskId);
    for (const id of this.dependents(t.id)) {
      const d = this.task(id);
      if (this.isReady(d) && d.assigneeId && !d.executorRef && !d.pausedReason) this.wake(d.assigneeId, 'task_assigned', { taskId: d.id }, `task:${d.id}`);
    }
    this.notifyUnassigned(t.projectId);
  }

  /** Ready tasks nobody works on that the lead is to assign; one the owner paused waits for him, not for the lead. */
  toAssign(projectId: string): Task[] {
    return this.tasks(projectId).filter((t) => !t.assigneeId && !t.takenOver && !t.pausedReason && this.isReady(t));
  }

  private notifyUnassigned(projectId: string) {
    const lead = this.lead(projectId);
    if (lead && this.toAssign(projectId).length) this.wake(lead.id, 'tasks_to_assign', {}, 'assign');
  }

  assignTask(taskId: string, agentId: string, by: Actor): Task {
    const t = this.task(taskId); const a = this.agent(agentId);
    if (a.projectId !== t.projectId) throw new TeamError('агент из другого проекта');
    this.db.update('tasks', t.id, { assigneeId: a.id, takenOver: false, updatedAt: now() });
    this.emit({ type: 'task.assigned', projectId: t.projectId, actor: by, taskId: t.id, summary: `«${t.title}» → ${a.alias}`, payload: { agentId: a.id } });
    if (this.isReady(this.task(t.id))) this.wake(a.id, 'task_assigned', { taskId: t.id }, `task:${t.id}`);
    return this.task(t.id);
  }

  updateTask(taskId: string, patch: { title?: string; description?: string; priority?: number; externalKey?: string | null; externalUrl?: string | null; prUrl?: string | null; workBase?: string | null; goalId?: string | null }, by: Actor): Task {
    const t = this.task(taskId);
    if (patch.goalId) this.goals.ofProject(patch.goalId, t.projectId);
    this.db.update('tasks', t.id, { ...patch, updatedAt: now() });
    this.emit({ type: 'task.updated', projectId: t.projectId, actor: by, taskId: t.id, summary: `«${t.title}»: ${Object.keys(patch).join(', ')}`, payload: patch });
    return this.task(t.id);
  }

  /**
   * The owner's pause of a task, with its reason; an empty reason lifts every pause that covers the task (its own and
   * its ticket's). Not a status and not a blocker: the task keeps its status, nobody is reminded of it and it is not
   * handed to the executor until the pause is lifted. Kept in `pauses` with a review date: the one given, else today + 7
   * (synchronous: the tracker's sprint is asked for only by Pauses.pauseTask).
   */
  setPause(taskId: string, reason: string | null, by: Actor, reviewOn?: string | null): Task {
    return this.pauses.setTask(taskId, reason, by, reviewOn);
  }

  setTaskStatus(taskId: string, status: TaskStatus, by: Actor, note?: string): Task {
    const t = this.task(taskId);
    if (t.status === status) return t;
    this.db.update('tasks', t.id, { status, updatedAt: now() });
    this.emit({ type: 'task.status', projectId: t.projectId, actor: by, taskId: t.id, summary: `«${t.title}»: ${t.status} → ${status}${note ? ` (${note})` : ''}`, payload: { from: t.status, to: status, note } });
    if (status === 'done' || status === 'verify' || status === 'obsolete' || status === 'cancelled') {
      this.releaseDependents(t.id);
    }
    if ((status === 'done' || status === 'obsolete' || status === 'cancelled') && t.parentId) this.closeUmbrella(t.parentId);
    // the owner's "for this task" grants end with the task
    if (status === 'done' || status === 'obsolete' || status === 'cancelled') this.guardGrantStore.revokeTask(t.id, `задача: ${status}`);
    // a finished task went back to rework: whatever was started from its branch is now behind
    if (t.status === 'verify' && (status === 'open' || status === 'in_progress' || status === 'blocked')) {
      for (const d of this.db.all<Task>('tasks', "base_task_id = ? AND status NOT IN ('done','obsolete','cancelled')", t.id)) {
        this.db.update('tasks', d.id, { staleBase: true });
        this.emit({ type: 'task.base_moved', projectId: t.projectId, actor: SYSTEM, taskId: d.id, summary: `«${d.title}» стоит на ветке задачи «${t.title}», которая ушла на доработку`, payload: { baseTaskId: t.id } });
      }
    }
    // …and came back: the tasks stacked on it can be brought up to date
    if (status === 'verify') {
      for (const d of this.db.all<Task>('tasks', 'base_task_id = ? AND stale_base = 1', t.id)) if (d.assigneeId) this.wake(d.assigneeId, 'base_changed', { taskId: d.id, baseTaskId: t.id }, `base:${d.id}`);
    }
    // work stacked on an accepted task has finished: the lead can merge what was waiting for it
    if (status === 'verify' && this.project(t.projectId).mergeBy === 'techlead' && this.tasks(t.projectId).some((x) => this.landable(x))) { const lead = this.lead(t.projectId); if (lead) this.wake(lead.id, 'tasks_to_land', {}, 'land'); }
    // …and what goes to an integration branch does not wait for anybody
    if (status === 'verify' && this.project(t.projectId).mergeBy === 'techlead' && this.landable(this.task(t.id))) { const lead = this.lead(t.projectId); if (lead) this.wake(lead.id, 'tasks_to_land', {}, 'land'); }
    // finished by the executor: the PM gathers such tasks into packages for the human testers
    if (status === 'verify') {
      // the team accepts its work itself: what a developer did directly goes to the tester, or to the lead when the team has none
      if (this.project(t.projectId).acceptance === 'executor') { const who = this.tester(t.projectId) ?? this.lead(t.projectId); if (who) this.wake(who.id, 'tasks_to_test', {}, 'test'); }
      else { const pm = this.pm(t.projectId); if (pm) this.wake(pm.id, 'tasks_to_package', {}, 'package'); }
    }
    // accepted work is merged by the tech lead when the owner delegated merging
    if (status === 'done' && this.landable(this.task(t.id)) && this.project(t.projectId).mergeBy === 'techlead') { const lead = this.lead(t.projectId); if (lead) this.wake(lead.id, 'tasks_to_land', {}, 'land'); }
    // finished work is news for the PM: someone outside may be waiting to hear about it
    if (status === 'done') this.tellPm(t.projectId, 'task_done', { taskId: t.id, note }, `done:${t.id}`, by);
    if (status === 'blocked') { const lead = this.lead(t.projectId); if (lead && lead.id !== by.id) this.wake(lead.id, 'task_blocked', { taskId: t.id, note }, `blocked:${t.id}`); this.tellPm(t.projectId, 'task_blocked', { taskId: t.id, note }, `blocked:${t.id}`, by); }
    return this.task(t.id);
  }

  /**
   * A task that only groups subtasks has no PR of its own to submit or land: it is done once every subtask is closed.
   * A task with its own work (executor run or PR) still goes through submission and acceptance.
   */
  private closeUmbrella(parentId: string) {
    const p = this.db.get<Task>('tasks', parentId);
    if (!p || p.takenOver || p.executorRef || p.prUrl || !['open', 'in_progress', 'blocked'].includes(p.status)) return;
    const kids = this.db.all<Task>('tasks', 'parent_id = ?', p.id);
    if (!kids.length || !kids.every((k) => k.status === 'done' || k.status === 'obsolete' || k.status === 'cancelled')) return;
    this.setTaskStatus(p.id, 'done', SYSTEM, 'все подзадачи закрыты');
  }

  recordIntake(taskId: string, agentId: string, ready: boolean, gaps: IntakeGap[]): Task {
    const t = this.task(taskId);
    this.db.update('tasks', t.id, { intake: { ready, gaps, at: now() }, updatedAt: now() });
    this.emit({ type: 'task.intake', projectId: t.projectId, actor: { kind: 'agent', id: agentId }, taskId: t.id, summary: ready ? `Входной контроль пройден: «${t.title}»` : `Входной контроль: пробелов ${gaps.length} в «${t.title}»`, payload: { ready, gaps } });
    return this.task(t.id);
  }

  /**
   * A task that is no longer needed. Nothing is deleted. Untouched tasks are closed by the caller directly;
   * a task with code or a counterpart in the company tracker goes through a decision.
   */
  markObsolete(taskId: string, reason: string, by: Actor): { applied: boolean; decisionId?: string } {
    const t = this.task(taskId);
    // a tracker key copied from the parent belongs to the parent: dropping the subtask leaves that issue alone
    const ownKey = t.externalKey && !(t.parentId && this.db.get<Task>('tasks', t.parentId)?.externalKey === t.externalKey);
    const touched = !!(t.executorRef || t.prUrl || ownKey);
    if (touched && by.kind === 'agent') {
      const d = this.decisions.propose({
        projectId: t.projectId, taskId: t.id, agentId: by.id!, title: `Признать задачу «${t.title}» неактуальной`,
        context: `Причина: ${reason}. По задаче уже есть ${[t.executorRef || t.prUrl ? 'наработки' : '', ownKey ? `связь с ${t.externalKey}` : ''].filter(Boolean).join(' и ')}.`,
        options: [{ key: 'obsolete', label: 'Признать неактуальной', consequences: 'Работа останавливается, ветка и наработки сохраняются.' }, { key: 'keep', label: 'Оставить в работе' }],
        recommendation: 'obsolete', rationale: reason, klass: 'product', reversible: true, importance: 'medium', confidence: 0.7,
        proposedPivotal: false, proposedDecider: { kind: 'owner' }, source: 'obsolete', sourceRef: reason,
      });
      return { applied: false, decisionId: d.id };
    }
    this.applyObsolete(t.id, reason, by);
    return { applied: true };
  }

  applyObsolete(taskId: string, reason: string, by: Actor) {
    const t = this.task(taskId);
    this.db.update('tasks', t.id, { obsoleteReason: reason });
    this.setTaskStatus(t.id, 'obsolete', by, reason);
    void this.exec.release(t.id, `задача признана неактуальной: ${reason}`);
    const affected = this.dependents(t.id);
    if (affected.length) {
      this.emit({ type: 'task.review_needed', projectId: t.projectId, actor: SYSTEM, taskId: t.id, summary: `Зависимые задачи требуют пересмотра: ${affected.length}`, payload: { tasks: affected } });
      const pm = this.pm(t.projectId); if (pm) this.wake(pm.id, 'dependents_review', { obsoleteTaskId: t.id, tasks: affected }, `obs:${t.id}`);
    }
  }

  /** The owner takes a task away from the team. */
  /** Something the PM has to know about happened in the project. Not told about what the PM did itself. */
  tellPm(projectId: string, reason: string, payload: Record<string, unknown>, dedupeKey: string, by?: Actor) {
    const pm = this.pm(projectId);
    if (pm && !(by?.kind === 'agent' && by.id === pm.id)) this.wake(pm.id, reason, payload, dedupeKey);
  }

  takeOver(taskId: string): Task {
    const t = this.task(taskId);
    this.db.update('tasks', t.id, { takenOver: true, assigneeId: null, updatedAt: now() });
    this.emit({ type: 'intervention.takeover', projectId: t.projectId, actor: OWNER, taskId: t.id, summary: `Владелец забрал задачу «${t.title}»`, payload: { previousAssignee: t.assigneeId } });
    return this.task(t.id);
  }

  /**
   * Safety net against a silent stall: an assigned task that could be worked on, with nothing pending around it
   * (no open decision, no executor run, its assignee idle with an empty queue) and no movement for a while.
   * The assignee is reminded, at most once per `everyMs`.
   */
  nudgeStalled(idleMs = 10 * 60_000, everyMs = 30 * 60_000, nowMs = Date.now()): Task[] {
    const out: Task[] = [];
    for (const t of this.db.all<Task>('tasks', `assignee_id IS NOT NULL AND taken_over = 0 AND executor_ref IS NULL AND status = 'open' AND ${PAUSE_FREE_SQL()}`)) {
      if (!this.isReady(t) || this.project(t.projectId).status !== 'active') continue;
      const a = this.db.get<Agent>('agents', t.assigneeId!); if (!a || a.status !== 'idle') continue;
      if (this.db.query<{ n: number }>("SELECT COUNT(*) n FROM wakeups WHERE agent_id = ? AND status IN ('queued','running')", a.id)[0]!.n) continue;
      if (this.db.query<{ n: number }>("SELECT COUNT(*) n FROM decisions WHERE task_id = ? AND status IN ('candidate','awaiting')", t.id)[0]!.n) continue;
      const last = this.db.query<{ ts: string | null }>('SELECT MAX(ts) ts FROM events WHERE task_id = ?', t.id)[0]!.ts ?? t.updatedAt;
      const nudged = this.db.query<{ ts: string | null }>("SELECT MAX(ts) ts FROM events WHERE task_id = ? AND type = 'task.nudged'", t.id)[0]!.ts;
      if (nowMs - Date.parse(last) < idleMs || (nudged && nowMs - Date.parse(nudged) < everyMs)) continue;
      this.emit({ type: 'task.nudged', projectId: t.projectId, actor: SYSTEM, taskId: t.id, summary: `«${t.title}» стоит без движения: ${a.alias} получает напоминание`, payload: { agentId: a.id } });
      this.wake(a.id, 'task_stalled', { taskId: t.id }, `stall:${t.id}`);
      out.push(t);
    }
    return out;
  }

  // ------------------------------------------------------------------ reports to the owner
  /** Reports of the agents that are still open: nobody has marked them as dealt with. */
  openReports(projectId?: string, limit = 30): { id: number; ts: string; projectId: string | null; actorId: string | null; taskId: string | null; payload: { text?: string } }[] {
    return this.db.all('events', `type = 'agent.report' AND id NOT IN (SELECT event_id FROM report_settled)${projectId ? ' AND project_id = ?' : ''} ORDER BY id DESC LIMIT ${Math.floor(limit)}`, ...(projectId ? [projectId] : []));
  }
  /**
   * A word to the owner from an agent. One matter reaches him once: when the task already has an open escalation, or
   * an open report from the last day, the new word does not go out but comes back to the agent with what is already
   * there. It then goes as an addition to that report (`additionTo`), as a new matter (`newMatter`), or not at all.
   */
  reportToOwner(agentId: string, input: { text: string; taskId?: string | null; additionTo?: number | null; newMatter?: boolean }):
    { sent: true; reportId: number } | { sent: false; escalation?: { id: string; what: string }; reports: { report_id: number; from: string; at: string; text: string }[] } {
    const a = this.agent(agentId); const taskId = input.taskId ?? null; if (taskId) this.task(taskId);
    const text = input.text.trim();
    if (input.additionTo != null) {
      const r = this.db.one<{ id: number; projectId: string | null; type: string; actorId: string | null }>('events', 'id = ?', input.additionTo);
      if (!r || r.type !== 'agent.report') throw new TeamError(`сообщение владельцу ${input.additionTo} не найдено`, 404);
      if (r.projectId !== a.projectId) throw new TeamError('это сообщение другого проекта');
      const id = this.emit({ type: 'agent.report', projectId: a.projectId, actor: { kind: 'agent', id: a.id }, taskId, summary: `${a.alias} (дополнение): ${text.replace(/\s+/g, ' ').slice(0, 600)}`, payload: { text, additionTo: r.id } }).id;
      return { sent: true, reportId: id };
    }
    if (taskId && !input.newMatter) {
      const gap = this.db.one<Gap>('gaps', "task_id = ? AND status = 'open'", taskId);
      const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
      const reports = this.openReports(a.projectId, 100).filter((r) => r.taskId === taskId && r.ts > dayAgo)
        .map((r) => ({ report_id: r.id, from: r.actorId ? this.agent(r.actorId).alias : '', at: r.ts, text: (r.payload.text ?? '').slice(0, 400) }));
      if (gap || reports.length) return { sent: false, ...(gap ? { escalation: { id: gap.id, what: gap.what.slice(0, 400) } } : {}), reports };
    }
    const id = this.emit({ type: 'agent.report', projectId: a.projectId, actor: { kind: 'agent', id: a.id }, taskId, summary: `${a.alias}: ${text.replace(/\s+/g, ' ').slice(0, 600)}`, payload: { text } }).id;
    return { sent: true, reportId: id };
  }
  /** Asks the owner about a call the guard's decision point put to him, the way set for the call's kind. */
  askOwner(ctx: DecideCtx, req: { why: string; guardRowId: string }): Promise<{ requestId: string }> {
    const ask = this.ownerAsks[ctx.call.kind];
    if (!ask) throw new TeamError(`одобрение владельца для «${ctx.call.kind}» не подключено`);
    return ask.ask(ctx, req);
  }
  /**
   * A word to the owner from aya itself (no agent, no project): shown with the team's reports and sent where they go.
   * `key` names the matter: while the setting `slot` holds the same key it is not said again. Returns whether it went out.
   */
  systemReport(text: string, key: string, slot = 'system.reported'): boolean {
    if (this.db.setting(slot) === key) return false;
    this.db.setSetting(slot, key);
    this.emit({ type: 'agent.report', actor: SYSTEM, summary: `aya: ${text.replace(/\s+/g, ' ').slice(0, 600)}`, payload: { text, system: key } });
    return true;
  }
  /** Takes a report off the owner's list: he dealt with it himself, or the agent saw that the matter is closed. */
  settleReport(eventId: number, by: Actor, why = ''): void {
    const e = this.db.one<{ id: number; projectId: string | null; type: string }>('events', 'id = ?', eventId);
    if (!e || e.type !== 'agent.report') throw new TeamError(`сообщение владельцу ${eventId} не найдено`, 404);
    if (by.kind === 'agent' && by.id && this.agent(by.id).projectId !== e.projectId) throw new TeamError('это сообщение другого проекта');
    if (this.db.query('SELECT 1 FROM report_settled WHERE event_id = ?', eventId).length) return;
    this.db.run('INSERT INTO report_settled (event_id, by_kind, by_id, why, at) VALUES (?,?,?,?,?)', eventId, by.kind, by.id ?? null, why.trim(), now());
    this.emit({ type: 'report.settled', projectId: e.projectId ?? undefined, actor: by, summary: `Сообщение владельцу снято (${this.actorName(by)})${why.trim() ? `: ${why.trim().slice(0, 200)}` : ''}`, payload: { reportId: eventId } });
  }

  /** The owner's word to an agent, from the console or the project's chat: the agent is woken up to act on it. */
  ownerNote(agentId: string, text: string, taskId: string | null = null, via?: string) {
    const a = this.agent(agentId);
    this.emit({ type: 'intervention.note', projectId: a.projectId, actor: OWNER, taskId, summary: `Владелец → ${a.alias}: ${text.slice(0, 160)}`, payload: { agentId: a.id, text, ...(via ? { via } : {}) } });
    this.wake(a.id, 'owner_note', { text, taskId, ...(via ? { via } : {}) });
  }

  // ------------------------------------------------------------------ memory
  /** A note for the turns to come. With a topic it takes the place of the earlier note on the same topic instead of piling up next to it. Returns the notes it replaced. */
  appendMemory(scope: 'agent' | 'project' | 'role', id: string, text: string, by: Actor, topic?: string | null): string[] {
    const table = scope === 'agent' ? 'agents' : scope === 'role' ? 'roles' : 'projects';
    const cur = this.db.get<{ memory: string }>(table, id)?.memory ?? '';
    const tag = topic?.trim().replace(/[\[\]\n]/g, ' ').trim() || null;
    const entries = splitJournal(cur);
    const kept = tag ? entries.filter((e) => !e.startsWith('- ') || e.slice(13, 13 + tag.length + 3).toLowerCase() !== `[${tag}]:`.toLowerCase()) : entries;
    const line = `- ${now().slice(0, 10)}${tag ? ` [${tag}]` : ''}: ${text.trim()}`;
    this.db.update(table, id, { memory: [...kept, line].join('\n') });
    const projectId = scope === 'project' ? id : by.kind === 'agent' && by.id ? this.agent(by.id).projectId : scope === 'agent' ? this.agent(id).projectId : undefined;
    this.emit({ type: 'memory.appended', projectId, actor: by, summary: `Память (${scope === 'agent' ? 'агент' : scope === 'role' ? `роль ${this.role(id).title}` : 'проект'}): ${text.trim().slice(0, 120)}`, payload: { scope, id } });
    return entries.filter((e) => !kept.includes(e));
  }

  /** The owner's rules for every project and every role. Only the owner writes them. */
  globalMemory(): string { return this.db.setting('memory') ?? ''; }
  setGlobalMemory(text: string) {
    this.db.setSetting('memory', text);
    this.emit({ type: 'memory.edited', actor: OWNER, summary: 'Владелец поправил общую память' });
  }

  // ------------------------------------------------------------------ what the team has no means for
  gaps(projectId?: string, status?: Gap['status']): Gap[] {
    const where: string[] = []; const params: string[] = [];
    if (projectId) { where.push('project_id = ?'); params.push(projectId); }
    if (status) { where.push('status = ?'); params.push(status); }
    return this.db.all<Gap>('gaps', `${where.join(' AND ') || '1=1'} ORDER BY created_at DESC`, ...params);
  }
  /** One open record per task: what a second agent has to add goes into the one that is there. */
  reportGap(agentId: string, input: { what: string; needed: string; taskId?: string | null }): { gap: Gap; added: boolean } {
    const a = this.agent(agentId); if (input.taskId) this.task(input.taskId);
    const same = input.taskId ? this.db.one<Gap>('gaps', "task_id = ? AND status = 'open'", input.taskId) : undefined;
    if (same) {
      // what a second word adds (an answer to the assistant's question, a detail) goes to him as an addition
      if (this.escalation) this.sendEscalation(same, `[aya] дополнение к эскалации ${same.id}\nОт: ${a.alias} (${this.role(a.roleId).title}), проект «${this.project(a.projectId).name}»\n${input.what.trim()}\n${input.needed.trim()}`);
      return { gap: same, added: false };
    }
    const g: Gap = { id: newId('g'), projectId: a.projectId, agentId: a.id, taskId: input.taskId ?? null, what: input.what.trim(), needed: input.needed.trim(), status: 'open', note: null, createdAt: now(), closedAt: null };
    this.db.insert('gaps', g);
    const author = `${a.alias} (${this.role(a.roleId).title})`;
    const t = g.taskId ? this.db.get<Task>('tasks', g.taskId) : undefined;
    // a looping agent must not flood the assistant: past the hourly cap of a project the record stays, unsent
    const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
    const recent = this.db.query<{ n: number }>('SELECT COUNT(*) n FROM gaps WHERE project_id = ? AND created_at > ?', g.projectId, hourAgo)[0]!.n;
    const escalated = !!this.escalation && recent <= this.escalationsPerHour;
    this.emit({ type: 'gap.reported', projectId: g.projectId, actor: { kind: 'agent', id: a.id }, taskId: g.taskId, summary: `${a.alias}: команде нечем сделать — ${g.what.slice(0, 140)}. Не хватает: ${g.needed.slice(0, 140)}`, payload: { gapId: g.id, ...(escalated ? { escalated: true } : {}) } });
    if (escalated) {
      const text = `[aya] эскалация ${g.id}\nПроект «${this.project(g.projectId).name}», ${author}${t ? `, задача ${t.id} «${t.title}»` : ''}\nЧто нужно было сделать: ${g.what}\nЧего не хватило: ${g.needed}`;
      this.sendEscalation(g, text);
    }
    return { gap: g, added: true };
  }
  private sendEscalation(g: Gap, text: string) {
    void this.escalation!(text).catch((e) => this.emit({ type: 'gateway.error', projectId: g.projectId, actor: SYSTEM, taskId: g.taskId, summary: `Эскалация ${g.id} не ушла ассистенту: ${e instanceof Error ? e.message : String(e)}`, payload: { gapId: g.id } }));
  }
  /** The assistant answers an agent about its escalation, or asks it something: this is not the owner's word. */
  assistantNote(agentId: string, text: string): Wakeup | null {
    const a = this.agent(agentId);
    this.emit({ type: 'assistant.note', projectId: a.projectId, actor: SYSTEM, summary: `Ассистент → ${a.alias}: ${text.replace(/\s+/g, ' ').slice(0, 200)}`, payload: { agentId: a.id, text } });
    return this.wake(a.id, 'assistant_note', { text });
  }
  closeGap(id: string, note?: string, by: Actor = OWNER): Gap {
    const g = this.db.get<Gap>('gaps', id); if (!g) throw new TeamError(`запись ${id} не найдена`, 404);
    if (g.status === 'closed') return g;
    this.db.update('gaps', g.id, { status: 'closed', note: note?.trim() || null, closedAt: now() });
    this.emit({ type: 'gap.closed', projectId: g.projectId, actor: by, taskId: g.taskId, summary: `Закрыто: ${g.what.slice(0, 140)}${note ? ` (${note.slice(0, 200)})` : ''}`, payload: { gapId: g.id } });
    // whoever reported it, and whoever does the task, can go on; the one who closed it knows already
    const self = by.kind === 'agent' ? by.id : null;
    if (g.agentId !== self) this.wake(g.agentId, 'gap_closed', { gapId: g.id }, `gap:${g.id}`);
    const t = g.taskId ? this.db.get<Task>('tasks', g.taskId) : undefined;
    if (t?.assigneeId && t.assigneeId !== g.agentId && t.assigneeId !== self) this.wake(t.assigneeId, 'gap_closed', { gapId: g.id }, `gap:${g.id}`);
    return this.db.get<Gap>('gaps', g.id)!;
  }

  // ------------------------------------------------------------------ repositories
  /** The repositories of a project. One set up before a project could have several is a list of one. */
  repos(p: Project): Repo[] {
    if (p.repos?.length) return p.repos;
    return p.repoPath ? [{ name: path.basename(p.repoPath).replace(/[^A-Za-z0-9._-]/g, '-') || 'repo', path: p.repoPath, baseBranch: p.baseBranch }] : [];
  }
  /** The repository a piece of code work goes to: the only one, or the one named. */
  repoFor(p: Project, name?: string | null): Repo {
    const repos = this.repos(p);
    if (!repos.length) throw new TeamError('у проекта не задан репозиторий');
    if (repos.length === 1 && !name) return repos[0]!;
    const r = repos.find((x) => x.name === name);
    if (!r) throw new TeamError(`${name ? `в проекте нет репозитория «${name}»` : 'в проекте несколько репозиториев'}: укажи repo, один из: ${repos.map((x) => x.name).join(', ')}`);
    return r;
  }
  setRepos(projectId: string, input: { name: string; path: string; baseBranch?: string | null }[]): Project {
    const p = this.project(projectId); const seen = new Set<string>();
    const repos: Repo[] = input.map((r) => {
      const name = r.name.trim(); const dir = r.path.trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new TeamError(`имя репозитория «${name}»: латинские буквы, цифры, точка, дефис и подчёркивание`);
      if (seen.has(name)) throw new TeamError(`репозиторий «${name}» назван дважды`);
      if (!fs.existsSync(path.join(dir, '.git'))) throw new TeamError(`в каталоге ${dir} нет репозитория git`);
      seen.add(name);
      return { name, path: dir, baseBranch: r.baseBranch?.trim() || null };
    });
    this.db.update('projects', p.id, { repos, repoPath: repos[0]?.path ?? null, baseBranch: repos[0]?.baseBranch ?? null });
    this.emit({ type: 'project.updated', projectId: p.id, actor: OWNER, summary: `Репозитории проекта: ${repos.map((r) => `${r.name}${r.baseBranch ? ` (${r.baseBranch})` : ''}`).join(', ') || 'нет'}`, payload: { repos } });
    return this.project(p.id);
  }

  // ------------------------------------------------------------------ pause / resume
  setProjectStatus(projectId: string, status: 'active' | 'paused') {
    this.db.update('projects', projectId, { status });
    this.emit({ type: status === 'paused' ? 'intervention.project_paused' : 'intervention.project_resumed', projectId, actor: OWNER, summary: status === 'paused' ? 'Проект поставлен на паузу' : 'Проект возобновлён' });
    if (status === 'active') for (const l of this.wakeListeners) { try { l({} as Wakeup); } catch { /* ignore */ } }
  }
  setAgentStatus(agentId: string, status: 'idle' | 'paused') {
    const a = this.agent(agentId);
    this.db.update('agents', a.id, { status });
    this.emit({ type: status === 'paused' ? 'intervention.agent_paused' : 'intervention.agent_resumed', projectId: a.projectId, actor: OWNER, summary: `${a.alias}: ${status === 'paused' ? 'пауза' : 'возобновлён'}`, payload: { agentId: a.id } });
    if (status === 'idle') for (const l of this.wakeListeners) { try { l({} as Wakeup); } catch { /* ignore */ } }
  }
}

const LATIN: Record<string, string> = { а: 'a', б: 'b', в: 'v', г: 'h', ґ: 'g', д: 'd', е: 'e', ё: 'e', є: 'ie', ж: 'zh', з: 'z', и: 'y', і: 'i', ї: 'i', й: 'i', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'iu', я: 'ia' };
/** A name in Latin letters, so that a name written in Cyrillic and its Latin spelling can be compared; g and h are one letter. */
function latin(s: string): string { return [...s.toLowerCase()].map((c) => LATIN[c] ?? c).join('').replace(/g/g, 'h'); }
