import { createHash } from 'node:crypto';
import { newId, now, type SqlValue } from '../db.js';
import type { Agent, MemoryChange, MemoryRule, MemoryScope, MemorySection, MemoryTopic, MemoryVersion, MemoryWithdrawn, Project } from '../types.js';
import { OWNER, TeamError, type Team } from '../team.js';
import { entries, removedEntries, tailOf, type JournalEntry } from './journal.js';
import { memorySettings } from './settings.js';
import { bodyChars } from './schema.js';
import type { MemoryCompressor } from './compress.js';

/** What a section is called in the system prompt; the same heading the raw journal had. */
export const HEADINGS: Record<MemoryScope, string> = { project: '# Память проекта', agent: '# Твоя память' };
/** A proposed version younger than this is made live as it is when the owner confirms the rules; an older one is compressed again first. */
export const REVIEW_FRESH_MS = 24 * 3_600_000;
/** Redirects followed at most, when a topic is read by an old slug. */
const HOPS = 5;

const SECTION_COLS: Record<string, string> = {
  liveVersionId: 'live_version_id', rulesReviewedAt: 'rules_reviewed_at', compressedAt: 'compressed_at', attemptedAt: 'attempted_at',
  lastFullCheckAt: 'last_full_check_at', fails: 'fails', withdrawn: 'withdrawn',
};
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const byCreated = (a: { createdAt: string; id: string }, b: { createdAt: string; id: string }) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
/** Local midnight of the server, as an ISO moment: the day of the spend limit. */
export const dayStart = (ms = Date.now()) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.toISOString(); };

/**
 * The compressed state of memory: protected rules, topics (in full or as index lines), versions with what each used
 * of the journal, the log of what the passes removed, merged and found disputed, and a full-text index. The raw journal
 * (`projects.memory`, `agents.memory`) stays as it is; it is read here, never rewritten.
 */
export class MemoryStore {
  /** The daily pass; set by the service (and by tests). Without it nothing is compressed. */
  compressor: MemoryCompressor | null = null;
  /** The tail last put into the search index, per section: rebuilt when it differs. */
  private tailIndexed = new Map<string, string>();
  constructor(private team: Team) {}
  private get db() { return this.team.db; }
  settings() { return memorySettings(this.db); }

  // ------------------------------------------------------------------ sections
  owner(scope: MemoryScope, id: string): Project | Agent {
    return scope === 'project' ? this.team.project(id) : this.team.agent(id);
  }
  name(scope: MemoryScope, id: string): string {
    if (scope === 'project') return `проект «${this.team.project(id).name}»`;
    const a = this.team.agent(id); return `${a.alias} (${this.team.project(a.projectId).name})`;
  }
  projectOf(scope: MemoryScope, id: string): string | null {
    if (scope === 'project') return id;
    return this.db.get<Agent>('agents', id)?.projectId ?? null;
  }
  journal(scope: MemoryScope, id: string): string { return this.db.get<{ memory: string }>(scope === 'project' ? 'projects' : 'agents', id)?.memory ?? ''; }

  section(scope: MemoryScope, id: string): MemorySection {
    const r = this.db.query<Record<string, unknown>>('SELECT * FROM memory_sections WHERE scope = ? AND owner_id = ?', scope, id)[0];
    if (!r) return { scope, ownerId: id, liveVersionId: null, rulesReviewedAt: null, compressedAt: null, attemptedAt: null, lastFullCheckAt: null, fails: 0, withdrawn: [] };
    let withdrawn: MemoryWithdrawn[] = []; try { withdrawn = JSON.parse(String(r.withdrawn ?? '[]')) as MemoryWithdrawn[]; } catch { /* broken: none */ }
    return {
      scope, ownerId: id, liveVersionId: (r.live_version_id as string | null) ?? null, rulesReviewedAt: (r.rules_reviewed_at as string | null) ?? null,
      compressedAt: (r.compressed_at as string | null) ?? null, attemptedAt: (r.attempted_at as string | null) ?? null,
      lastFullCheckAt: (r.last_full_check_at as string | null) ?? null, fails: Number(r.fails ?? 0), withdrawn,
    };
  }
  /** Writes fields of a section, making its row first if it has none. */
  updateSection(scope: MemoryScope, id: string, patch: Partial<Omit<MemorySection, 'scope' | 'ownerId'>>) {
    this.db.run('INSERT INTO memory_sections (scope, owner_id) VALUES (?, ?) ON CONFLICT(scope, owner_id) DO NOTHING', scope, id);
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
    if (!entries.length) return;
    const vals: SqlValue[] = entries.map(([k, v]) => (k === 'withdrawn' ? JSON.stringify(v) : (v as SqlValue)));
    this.db.run(`UPDATE memory_sections SET ${entries.map(([k]) => `${SECTION_COLS[k]} = ?`).join(', ')} WHERE scope = ? AND owner_id = ?`, ...vals, scope, id);
  }

  version(id: string | null | undefined): MemoryVersion | null {
    if (!id) return null;
    return this.db.get<MemoryVersion>('memory_versions', id)
      ?? this.db.rows<MemoryVersion>('memory_versions', 'SELECT * FROM archive.memory_versions WHERE id = ?', id)[0] ?? null;
  }
  live(scope: MemoryScope, id: string): MemoryVersion | null { return this.version(this.section(scope, id).liveVersionId); }
  /** The version waiting for the owner's look at the rules, if any. */
  proposed(scope: MemoryScope, id: string): MemoryVersion | null {
    return this.db.one<MemoryVersion>('memory_versions', "scope = ? AND owner_id = ? AND status = 'proposed' ORDER BY created_at DESC", scope, id) ?? null;
  }
  /** Waiting for the owner: the first pass is done and the rules are not looked at yet. */
  awaitingReview(scope: MemoryScope, id: string): boolean { return !this.section(scope, id).rulesReviewedAt && !!this.proposed(scope, id); }

  /** The live topics, redirects included, by slug. */
  topics(scope: MemoryScope, id: string): MemoryTopic[] { return this.db.all<MemoryTopic>('memory_topics', 'scope = ? AND owner_id = ? ORDER BY slug', scope, id).map(({ scope: _s, ownerId: _o, ...t }: MemoryTopic & { scope?: string; ownerId?: string }) => t); }
  rules(scope: MemoryScope, id: string, statuses: MemoryRule['status'][] = ['proposed', 'approved']): MemoryRule[] {
    return this.db.all<MemoryRule>('memory_rules', `scope = ? AND owner_id = ? AND status IN (${statuses.map(() => '?').join(',')})`, scope, id, ...statuses).sort(byCreated);
  }
  rule(id: string): MemoryRule { const r = this.db.get<MemoryRule>('memory_rules', id); if (!r) throw new TeamError('правило не найдено', 404); return r; }

  /** The entries of the journal no live version has used: all of it while there is none. */
  tail(scope: MemoryScope, id: string): JournalEntry[] { return tailOf(this.journal(scope, id), this.live(scope, id)?.consumed); }

  // ------------------------------------------------------------------ what the agents see
  /**
   * The section as it goes into the system prompt. Without a live version (no pass yet, or the rules are not looked
   * at), or in mode `full`, it is the raw journal under its heading, byte for byte as before. With one: the approved
   * rules word for word, the body topics in full, an index line per other topic, and how to read the rest. Only the
   * live state feeds it, so a new entry of the journal does not change it (the entry comes in the turn's message).
   */
  sectionSystem(scope: MemoryScope, id: string, journal: string, heading = HEADINGS[scope]): string {
    const plain = journal ? `${heading}\n\n${journal}` : '';
    if (this.settings().mode === 'full') return plain;
    const sec = this.section(scope, id);
    if (!sec.liveVersionId) return plain;
    const rules = this.rules(scope, id, ['approved']);
    const topics = this.topics(scope, id).filter((t) => !t.redirectTo);
    const body = topics.filter((t) => t.place === 'body'); const index = topics.filter((t) => t.place === 'index');
    const parts = [
      rules.length ? `## Правила\n\n${rules.map((r) => `- ${r.text}`).join('\n')}` : '',
      body.length ? `## Основное\n\n${body.map((t) => `### ${t.title} (${t.slug}${t.disputed && !t.disputed.answer ? ', спорно' : ''})\n\n${t.text}`).join('\n\n')}` : '',
      index.length ? `## Темы\n\n${index.map((t) => `- ${t.slug}: ${t.title} — ${t.summary}${t.disputed && !t.disputed.answer ? ' (спорно)' : ''}`).join('\n')}` : '',
    ].filter(Boolean);
    if (!parts.length) return '';
    return [heading, ...parts, 'Тему целиком читай memory_read, ищи memory_search.'].join('\n\n');
  }

  /**
   * The entries written since the last pass, for the message of a turn that starts a new session: after the digest,
   * before the wakeups. Only for sections shown compressed; a section shown whole has them in the system prompt.
   */
  tailBlock(agent: Agent, project: Project): string {
    if (this.settings().mode === 'full') return '';
    const parts: string[] = [];
    for (const [scope, id, journal, title] of [['project', project.id, project.memory, '## Память проекта'], ['agent', agent.id, agent.memory, '## Твоя память']] as const) {
      const live = this.live(scope, id); if (!live) continue;
      const tail = tailOf(journal, live.consumed);
      if (tail.length) parts.push(`${title}\n\n${tail.map((e) => e.text).join('\n')}`);
    }
    return parts.length ? `# Новые записи памяти с последнего сжатия\n\n${parts.join('\n\n')}` : '';
  }

  // ------------------------------------------------------------------ the owner rewrote a journal
  /**
   * Called when the owner overwrites a journal: an entry gone (or edited, which is the old one gone) that a version
   * had used is withdrawn, and the next pass must remove what came from it. An entry that had become a rule takes its
   * rule with it. An entry that comes back leaves the list.
   */
  journalEdited(scope: MemoryScope, id: string, before: string, after: string) {
    const sec = this.section(scope, id);
    const gone = removedEntries(before, after);
    const live = this.version(sec.liveVersionId); const proposed = this.proposed(scope, id);
    const withdrawn = [...sec.withdrawn];
    for (const e of gone) {
      const to = live?.consumed[e.hash] ?? proposed?.consumed[e.hash];
      if (to === undefined || to === 'superseded') continue;
      if (to === 'rule') { for (const r of this.db.all<MemoryRule>('memory_rules', "scope = ? AND owner_id = ? AND source_hash = ? AND status != 'removed'", scope, id, e.hash)) this.setRuleRemoved(r, 'запись, из которой оно взято, снята владельцем'); continue; }
      if (!withdrawn.some((w) => w.hash === e.hash)) withdrawn.push({ hash: e.hash, text: e.text, to, at: now() });
    }
    const back = new Set(entries(after).map((e) => e.hash));
    const kept = withdrawn.filter((w) => !back.has(w.hash));
    if (kept.length !== sec.withdrawn.length || kept.some((w, i) => w.hash !== sec.withdrawn[i]?.hash)) this.updateSection(scope, id, { withdrawn: kept });
  }

  // ------------------------------------------------------------------ versions and topics
  /** Replaces the live topics of a section and their search rows, in the caller's transaction. */
  writeTopics(scope: MemoryScope, id: string, topics: MemoryTopic[]) {
    this.db.run('DELETE FROM memory_topics WHERE scope = ? AND owner_id = ?', scope, id);
    for (const t of topics) this.db.insert('memory_topics', { scope, ownerId: id, slug: t.slug, title: t.title, summary: t.summary, text: t.text, place: t.place, pin: t.pin, redirectTo: t.redirectTo, disputed: t.disputed, updatedAt: t.updatedAt });
    this.indexTopics(scope, id, topics);
  }
  /** Rewrites the snapshot (and the consumed map) of a version in place: owner metadata, not a new state. */
  patchVersion(v: MemoryVersion, patch: { snapshot?: MemoryVersion['snapshot']; consumed?: Record<string, string> }) {
    this.db.update('memory_versions', v.id, patch);
  }
  /** A version made by the owner from a set of topics: the live one becomes superseded. */
  makeLive(scope: MemoryScope, id: string, by: MemoryVersion['by'], topics: MemoryTopic[], consumed: Record<string, string>, base: string | null): MemoryVersion {
    const at = now(); const sec = this.section(scope, id);
    const v: MemoryVersion = { id: newId('mv'), scope, ownerId: id, createdAt: at, by, status: 'live', baseVersionId: base, snapshot: { topics }, consumed, rejectReason: null, model: null, costUsd: 0, notes: null };
    if (sec.liveVersionId) this.db.update('memory_versions', sec.liveVersionId, { status: 'superseded' });
    this.db.insert('memory_versions', v);
    this.writeTopics(scope, id, topics);
    this.updateSection(scope, id, { liveVersionId: v.id });
    return v;
  }
  /** The rules of a pass's proposal become live as the owner confirmed them: the proposed version goes live as it is. */
  promote(v: MemoryVersion) {
    const sec = this.section(v.scope, v.ownerId);
    this.db.tx(() => {
      if (sec.liveVersionId && sec.liveVersionId !== v.id) this.db.update('memory_versions', sec.liveVersionId, { status: 'superseded' });
      this.db.update('memory_versions', v.id, { status: 'live' });
      this.writeTopics(v.scope, v.ownerId, v.snapshot.topics);
      this.updateSection(v.scope, v.ownerId, { liveVersionId: v.id, compressedAt: sec.compressedAt ?? v.createdAt });
    });
  }
  /** Takes a hash out of `consumed` of the live and the proposed version, so its entry is in the tail again. */
  dropConsumed(scope: MemoryScope, id: string, hash: string) {
    for (const v of [this.live(scope, id), this.proposed(scope, id)]) {
      if (!v || !(hash in v.consumed)) continue;
      const { [hash]: _gone, ...rest } = v.consumed;
      this.patchVersion(v, { consumed: rest });
    }
  }

  // ------------------------------------------------------------------ the owner's actions
  private ownerEvent(scope: MemoryScope, id: string, type: string, summary: string, payload: Record<string, unknown> = {}) {
    this.team.emit({ type, projectId: this.projectOf(scope, id), actor: OWNER, summary, payload: { scope, id, ...payload } });
  }
  /** `returnEntry`: the rule's entry goes back to the tail (taken away by the owner); not when a newer rule replaced it. */
  private setRuleRemoved(r: MemoryRule, why: string, returnEntry = true) {
    this.db.update('memory_rules', r.id, { status: 'removed', decidedAt: now() });
    if (r.sourceHash && returnEntry) this.dropConsumed(r.scope, r.ownerId, r.sourceHash);
    this.ownerEvent(r.scope, r.ownerId, 'memory.rule_removed', `Правило памяти снято (${why}): ${r.text.slice(0, 120)}`, { ruleId: r.id });
  }
  addRule(scope: MemoryScope, id: string, text: string): MemoryRule {
    this.owner(scope, id);
    const t = text.trim(); if (!t) throw new TeamError('пустое правило');
    const reviewed = !!this.section(scope, id).rulesReviewedAt;
    const r: MemoryRule = { id: newId('mr'), scope, ownerId: id, text: t, status: reviewed ? 'approved' : 'proposed', sourceHash: null, origin: 'owner', replaces: null, versionId: null, createdAt: now(), decidedAt: reviewed ? now() : null };
    this.db.insert('memory_rules', r);
    this.ownerEvent(scope, id, 'memory.rule_added', `Владелец добавил правило памяти (${this.name(scope, id)}): ${t.slice(0, 120)}`, { ruleId: r.id });
    return r;
  }
  editRule(ruleId: string, text: string): MemoryRule {
    const r = this.rule(ruleId); const t = text.trim();
    if (!t) throw new TeamError('пустое правило');
    if (r.status === 'removed') throw new TeamError('правило снято', 409);
    this.db.update('memory_rules', r.id, { text: t });
    this.ownerEvent(r.scope, r.ownerId, 'memory.rule_edited', `Владелец поправил правило памяти: ${t.slice(0, 120)}`, { ruleId: r.id });
    return this.rule(r.id);
  }
  /** The owner takes a rule away (in the review, or later with «убрать»): its entry goes back to the tail. */
  removeRule(ruleId: string): MemoryRule {
    const r = this.rule(ruleId);
    if (r.status === 'removed') throw new TeamError('правило уже снято', 409);
    this.db.tx(() => this.setRuleRemoved(r, 'владелец'));
    return this.rule(r.id);
  }
  /**
   * The owner's one look at the rules of the first pass: what is left proposed becomes approved, and the version goes
   * live. A proposal older than a day is compressed again on top of itself first; if that pass fails, the proposal
   * goes live as it is (the entries since it are in the tail).
   */
  async review(scope: MemoryScope, id: string): Promise<{ versionId: string; fresh: boolean }> {
    const sec = this.section(scope, id);
    if (sec.rulesReviewedAt) throw new TeamError('правила этого раздела уже просмотрены', 409);
    const v = this.proposed(scope, id); if (!v) throw new TeamError('предложенной версии нет: сжатия ещё не было', 409);
    this.db.tx(() => {
      this.updateSection(scope, id, { rulesReviewedAt: now() });
      for (const r of this.rules(scope, id, ['proposed'])) if (!r.replaces) this.db.update('memory_rules', r.id, { status: 'approved', decidedAt: now() });
    });
    this.ownerEvent(scope, id, 'memory.reviewed', `Владелец просмотрел правила памяти: ${this.name(scope, id)}`, { versionId: v.id });
    // no fresh pass during a quota pause or in mode full: the proposal goes live as it is, the entries since are the tail
    if (this.compressor && !this.compressor.paused() && this.compressor.nowMs() - Date.parse(v.createdAt) >= REVIEW_FRESH_MS) {
      const out = await this.compressor.run(scope, id, { base: v, trigger: 'review' }).catch(() => null);
      if (out?.status === 'live' && out.versionId) return { versionId: out.versionId, fresh: true };
    }
    const still = this.version(v.id);
    if (still?.status === 'proposed') this.promote(still);
    return { versionId: v.id, fresh: false };
  }
  /** The owner's answer to a proposed replacement of an approved rule. */
  answerConflict(ruleId: string, accept: boolean): MemoryRule {
    const r = this.rule(ruleId);
    if (!r.replaces || r.status !== 'proposed') throw new TeamError('это не вопрос о замене правила', 409);
    this.db.tx(() => {
      if (accept) {
        const old = this.db.get<MemoryRule>('memory_rules', r.replaces!);
        // the old entry is superseded by the new one: it does not come back to the tail
        if (old && old.status !== 'removed') this.setRuleRemoved(old, 'заменено новым по решению владельца', false);
        this.db.update('memory_rules', r.id, { status: 'approved', decidedAt: now() });
        this.ownerEvent(r.scope, r.ownerId, 'memory.rule_replaced', `Владелец заменил правило памяти: ${r.text.slice(0, 120)}`, { ruleId: r.id });
      } else this.setRuleRemoved(r, 'владелец оставил прежнее правило');
    });
    return this.rule(r.id);
  }
  /** Pins a live topic to the body or the index (null: unpins). The version stays: the pin is the owner's mark on it. */
  pin(scope: MemoryScope, id: string, slug: string, pin: 'body' | 'index' | null): MemoryTopic {
    const live = this.live(scope, id); if (!live) throw new TeamError('сжатой версии ещё нет', 409);
    const t = this.topics(scope, id).find((x) => x.slug === slug && !x.redirectTo); if (!t) throw new TeamError(`темы ${slug} нет`, 404);
    const next = { ...t, pin, place: pin ?? t.place };
    this.db.tx(() => {
      this.db.run('UPDATE memory_topics SET pin = ?, place = ? WHERE scope = ? AND owner_id = ? AND slug = ?', pin, next.place, scope, id, slug);
      this.patchVersion(live, { snapshot: { topics: live.snapshot.topics.map((x) => (x.slug === slug ? { ...x, pin, place: next.place } : x)) } });
    });
    this.ownerEvent(scope, id, 'memory.pinned', pin ? `Владелец закрепил тему ${slug}: ${pin === 'body' ? 'в основном' : 'в индексе'}` : `Владелец снял закрепление темы ${slug}`, { slug, pin });
    return next;
  }
  /** Brings an earlier version back as a new live one; the pins of now are kept on it. */
  restoreVersion(scope: MemoryScope, id: string, versionId: string): MemoryVersion {
    const old = this.version(versionId);
    if (!old || old.scope !== scope || old.ownerId !== id) throw new TeamError('версия не найдена', 404);
    if (old.status !== 'superseded') throw new TeamError('вернуть можно только прежнюю живую версию', 409);
    const pins = new Map(this.topics(scope, id).filter((t) => t.pin).map((t) => [t.slug, t.pin!]));
    const topics = old.snapshot.topics.map((t) => { const p = t.redirectTo ? undefined : pins.get(t.slug); return p ? { ...t, pin: p, place: p } : { ...t, pin: null }; });
    const journal = new Set(entries(this.journal(scope, id)).map((e) => e.hash));
    const consumed = Object.fromEntries(Object.entries(old.consumed).filter(([h]) => journal.has(h)));
    const v = this.db.tx(() => this.makeLive(scope, id, 'restore', topics, consumed, old.id));
    this.ownerEvent(scope, id, 'memory.version_restored', `Владелец вернул версию памяти от ${old.createdAt.slice(0, 16).replace('T', ' ')}: ${this.name(scope, id)}`, { versionId: v.id, from: old.id });
    return v;
  }
  /** Puts back what a pass removed or merged; a pass will not take it away again without a newer entry against it. */
  restoreChange(changeId: string): MemoryChange {
    const main = this.db.get<MemoryChange>('memory_changes', changeId);
    const c = main ?? this.db.rows<MemoryChange>('memory_changes', 'SELECT * FROM archive.memory_changes WHERE id = ?', changeId)[0];
    if (!c) throw new TeamError('изменение не найдено', 404);
    if (c.restoredAt) throw new TeamError('уже возвращено', 409);
    if (c.kind === 'disputed') throw new TeamError('спор не возвращают: на него отвечают', 409);
    const live = this.live(c.scope, c.ownerId); if (!live) throw new TeamError('сжатой версии нет', 409);
    const topics = live.snapshot.topics.map((t) => ({ ...t })); const at = now();
    if (c.kind === 'merged') {
      let old: MemoryTopic; try { old = JSON.parse(c.before) as MemoryTopic; } catch { throw new TeamError('прежняя тема не сохранилась', 409); }
      const i = topics.findIndex((t) => t.slug === c.topic);
      const back: MemoryTopic = { ...old, slug: c.topic, redirectTo: null, pin: null, disputed: null, updatedAt: at };
      if (i >= 0) topics[i] = back; else topics.push(back);
    } else {
      const t = topics.find((x) => x.slug === c.topic && !x.redirectTo);
      if (t) {
        t.text = c.after.trim() && t.text.includes(c.after) ? t.text.replace(c.after, c.before) : `${t.text}\n\n${c.before}`.trim();
        t.updatedAt = at;
      } else {
        // the topic was dropped whole: its title and place come from the version the pass started from
        const base = this.version(this.version(c.versionId)?.baseVersionId)?.snapshot.topics.find((x) => x.slug === c.topic);
        topics.push({ slug: c.topic, title: base?.title ?? c.topic, summary: base?.summary ?? c.before.split('\n')[0]!.slice(0, 160), text: c.before, place: base?.place ?? 'index', pin: null, redirectTo: null, disputed: null, updatedAt: at });
      }
    }
    topics.sort((x, y) => (x.slug < y.slug ? -1 : x.slug > y.slug ? 1 : 0));
    this.db.tx(() => {
      this.makeLive(c.scope, c.ownerId, 'owner', topics, live.consumed, live.id);
      if (main) this.db.update('memory_changes', c.id, { restoredAt: at });
      else this.db.run('UPDATE archive.memory_changes SET restored_at = ? WHERE id = ?', at, c.id);
    });
    this.ownerEvent(c.scope, c.ownerId, 'memory.change_restored', `Владелец вернул в память тему ${c.topic}: ${c.before.replace(/\s+/g, ' ').slice(0, 120)}`, { changeId: c.id });
    return { ...c, restoredAt: at };
  }
  /** The owner's answer to a disputed topic: kept on the topic, applied by the next pass. */
  answerDispute(scope: MemoryScope, id: string, slug: string, choice: 'a' | 'b' | 'both', note: string): MemoryTopic {
    const live = this.live(scope, id); if (!live) throw new TeamError('сжатой версии нет', 409);
    const t = this.topics(scope, id).find((x) => x.slug === slug && !x.redirectTo);
    if (!t?.disputed) throw new TeamError('по этой теме спора нет', 404);
    const disputed = { ...t.disputed, answer: { choice, note: note.trim(), at: now() } };
    this.db.tx(() => {
      this.db.run('UPDATE memory_topics SET disputed = ? WHERE scope = ? AND owner_id = ? AND slug = ?', JSON.stringify(disputed), scope, id, slug);
      this.patchVersion(live, { snapshot: { topics: live.snapshot.topics.map((x) => (x.slug === slug ? { ...x, disputed } : x)) } });
    });
    this.ownerEvent(scope, id, 'memory.dispute_answered', `Владелец ответил по спорной теме ${slug}: ${choice === 'both' ? 'верны обе' : `верна версия ${choice.toUpperCase()}`}${note.trim() ? `, ${note.trim().slice(0, 100)}` : ''}`, { slug, choice });
    return { ...t, disputed };
  }

  // ------------------------------------------------------------------ the search index
  private indexTopics(scope: MemoryScope, id: string, topics: MemoryTopic[]) {
    this.db.quiet(() => {
      this.db.run("DELETE FROM memory_fts WHERE scope = ? AND owner_id = ? AND kind = 'topic'", scope, id);
      for (const t of topics) if (!t.redirectTo) this.db.run("INSERT INTO memory_fts (scope, owner_id, kind, ref, title, summary, text) VALUES (?, ?, 'topic', ?, ?, ?, ?)", scope, id, t.slug, t.title, t.summary, t.text);
    });
  }
  /** Puts the section's tail into the index when it is not the one indexed last. */
  indexTail(scope: MemoryScope, id: string) {
    const tail = this.tail(scope, id);
    const sig = sha(tail.map((e) => e.hash).sort().join(','));
    const key = `${scope}:${id}`;
    if (this.tailIndexed.get(key) === sig) return;
    this.db.quiet(() => this.db.tx(() => {
      this.db.run("DELETE FROM memory_fts WHERE scope = ? AND owner_id = ? AND kind = 'tail'", scope, id);
      for (const e of tail) this.db.run("INSERT INTO memory_fts (scope, owner_id, kind, ref, title, summary, text) VALUES (?, ?, 'tail', ?, '', '', ?)", scope, id, e.hash, e.text);
    }));
    this.tailIndexed.set(key, sig);
  }

  // ------------------------------------------------------------------ what the agents read with tools
  /** The sections an agent may read: its project's, then its own. */
  private readable(agent: Agent, scope?: MemoryScope): [MemoryScope, string][] {
    const all: [MemoryScope, string][] = [['project', agent.projectId], ['agent', agent.id]];
    return scope ? all.filter(([s]) => s === scope) : all;
  }
  read(agent: Agent, slug: string, scope?: MemoryScope): string {
    const want = slug.trim().toLowerCase();
    const sections = this.readable(agent, scope);
    if (sections.every(([s, id]) => !this.section(s, id).liveVersionId)) return 'Сжатой памяти ещё нет: вся память показана в начале твоего промпта целиком.';
    for (const [s, id] of sections) {
      const topics = this.topics(s, id); let slugNow = want; let moved = false;
      for (let i = 0; i < HOPS; i++) { const r = topics.find((t) => t.slug === slugNow)?.redirectTo; if (!r) break; slugNow = r; moved = true; }
      const t = topics.find((x) => x.slug === slugNow && !x.redirectTo); if (!t) continue;
      const lines = [
        moved ? `Тема ${want} слита в тему ${t.slug}.` : '',
        `# ${t.title} (${t.slug})`, `Память: ${s === 'project' ? 'проекта' : 'твоя'}. Место: ${t.place === 'body' ? 'основное (уже в промпте целиком)' : 'индекс'}.`,
        t.text,
        t.disputed && !t.disputed.answer ? `Спорно: ${t.disputed.question}\nВерсия A: ${t.disputed.a.text}\nВерсия B: ${t.disputed.b.text}\nВладелец ещё не ответил; не опирайся на одну версию как на верную.` : '',
      ];
      return lines.filter(Boolean).join('\n\n');
    }
    return `Темы «${slug}» нет. Темы перечислены в разделе «Темы» памяти в начале промпта; поиск по словам: memory_search.`;
  }
  /** Words of the query, each quoted for FTS5: all of them must match, then any of them. */
  search(agent: Agent, query: string, scope?: MemoryScope): { hits: { scope: MemoryScope; kind: 'topic' | 'tail'; ref: string; title: string; snippet: string }[]; mode: 'all' | 'any' | 'none' } {
    const words = query.split(/\s+/).map((w) => w.trim()).filter(Boolean).slice(0, 12).map((w) => `"${w.replace(/"/g, '""')}"`);
    if (!words.length) return { hits: [], mode: 'none' };
    const sections = this.readable(agent, scope);
    for (const [s, id] of sections) this.indexTail(s, id);
    const where = sections.map(() => '(scope = ? AND owner_id = ?)').join(' OR ');
    const params = sections.flat();
    const run = (match: string) => this.db.query<{ scope: MemoryScope; kind: 'topic' | 'tail'; ref: string; title: string; snippet: string }>(
      `SELECT scope, kind, ref, title, snippet(memory_fts, -1, '«', '»', '…', 16) snippet FROM memory_fts WHERE memory_fts MATCH ? AND (${where}) ORDER BY bm25(memory_fts) LIMIT 20`, match, ...params);
    const all = run(words.join(' '));
    if (all.length || words.length === 1) return { hits: all, mode: all.length ? 'all' : 'none' };
    const any = run(words.join(' OR '));
    return { hits: any, mode: any.length ? 'any' : 'none' };
  }

  // ------------------------------------------------------------------ what the console reads
  /** Spend of passes since local midnight: one section's, or all of them. */
  spentToday(scope?: MemoryScope, id?: string, ms = Date.now()): number {
    const since = dayStart(ms);
    const r = scope && id
      ? this.db.query<{ s: number | null }>('SELECT SUM(cost_usd) s FROM memory_versions WHERE scope = ? AND owner_id = ? AND created_at >= ?', scope, id, since)[0]
      : this.db.query<{ s: number | null }>('SELECT SUM(cost_usd) s FROM memory_versions WHERE created_at >= ?', since)[0];
    return r?.s ?? 0;
  }
  sizes(scope: MemoryScope, id: string) {
    const s = this.settings(); const topics = this.topics(scope, id).filter((t) => !t.redirectTo);
    const tail = this.tail(scope, id);
    return {
      bodyChars: bodyChars(topics), bodyMax: scope === 'project' ? s.bodyMaxProject : s.bodyMaxAgent,
      rulesChars: this.rules(scope, id, ['approved']).reduce((n, r) => n + r.text.length, 0),
      topics: topics.length, indexCount: topics.filter((t) => t.place === 'index').length, indexMax: s.indexMax,
      tailEntries: tail.length, tailChars: tail.reduce((n, e) => n + e.text.length, 0), journalChars: this.journal(scope, id).length,
    };
  }
  status(scope: MemoryScope, id: string): 'none' | 'review' | 'live' | 'failing' {
    const sec = this.section(scope, id);
    if (sec.fails >= 2) return 'failing';
    if (sec.liveVersionId) return 'live';
    return this.proposed(scope, id) ? 'review' : 'none';
  }
  state(scope: MemoryScope, id: string) {
    const owner = this.owner(scope, id); const sec = this.section(scope, id); const live = this.version(sec.liveVersionId);
    const proposed = this.proposed(scope, id);
    const rules = this.rules(scope, id, ['proposed', 'approved']);
    return {
      scope, id, name: this.name(scope, id), projectId: this.projectOf(scope, id), settings: this.settings(),
      status: this.status(scope, id), journal: owner.memory,
      section: { compressedAt: sec.compressedAt, attemptedAt: sec.attemptedAt, rulesReviewedAt: sec.rulesReviewedAt, lastFullCheckAt: sec.lastFullCheckAt, fails: sec.fails, withdrawn: sec.withdrawn },
      live: live ? { id: live.id, createdAt: live.createdAt, by: live.by, notes: live.notes ?? [] } : null,
      proposed: proposed ? { id: proposed.id, createdAt: proposed.createdAt, topics: proposed.snapshot.topics.filter((t) => !t.redirectTo), notes: proposed.notes ?? [] } : null,
      rules: rules.filter((r) => !r.replaces), conflicts: rules.filter((r) => r.replaces).map((r) => ({ ...r, old: this.db.get<MemoryRule>('memory_rules', r.replaces!)?.text ?? '' })),
      topics: this.topics(scope, id).filter((t) => !t.redirectTo), redirects: this.topics(scope, id).filter((t) => t.redirectTo).map((t) => ({ from: t.slug, to: t.redirectTo })),
      tail: this.tail(scope, id), sizes: this.sizes(scope, id), spentToday: this.spentToday(scope, id),
      blocked: this.compressor ? this.compressor.blocked(scope, id, { now: true }) : 'сжатие не подключено',
      running: this.compressor?.running === `${scope}:${id}`,
    };
  }
  versions(scope: MemoryScope, id: string) {
    const cols = this.db.columns('memory_versions').join(', ');
    const rows = this.db.rows<MemoryVersion>('memory_versions', `SELECT * FROM (SELECT ${cols} FROM main.memory_versions WHERE scope = ? AND owner_id = ? UNION ALL SELECT ${cols} FROM archive.memory_versions WHERE scope = ? AND owner_id = ?) ORDER BY created_at DESC, id DESC LIMIT 100`, scope, id, scope, id);
    return rows.map(({ snapshot, consumed, ...v }) => ({ ...v, topics: snapshot.topics.filter((t) => !t.redirectTo).length, bodyChars: bodyChars(snapshot.topics), entries: Object.keys(consumed).length }));
  }
  versionOf(scope: MemoryScope, id: string, versionId: string): MemoryVersion {
    const v = this.version(versionId); if (!v || v.scope !== scope || v.ownerId !== id) throw new TeamError('версия не найдена', 404);
    return v;
  }
  changes(scope: MemoryScope, id: string): MemoryChange[] {
    const cols = this.db.columns('memory_changes').join(', ');
    return this.db.rows<MemoryChange>('memory_changes', `SELECT * FROM (SELECT ${cols} FROM main.memory_changes WHERE scope = ? AND owner_id = ? UNION ALL SELECT ${cols} FROM archive.memory_changes WHERE scope = ? AND owner_id = ?) ORDER BY created_at DESC, id DESC LIMIT 200`, scope, id, scope, id);
  }
  /** Every section with something in it: sizes, the last pass, the spend of today. */
  report() {
    const rows: ({ scope: MemoryScope; id: string; name: string; projectId: string | null; status: string; compressedAt: string | null; fails: number; spentToday: number } & ReturnType<MemoryStore['sizes']>)[] = [];
    const sections: [MemoryScope, string][] = [
      ...this.db.query<{ id: string }>('SELECT id FROM projects ORDER BY created_at').map((r) => ['project', r.id] as [MemoryScope, string]),
      ...this.db.query<{ id: string }>('SELECT id FROM agents ORDER BY created_at').map((r) => ['agent', r.id] as [MemoryScope, string]),
    ];
    for (const [scope, id] of sections) {
      const sec = this.section(scope, id);
      if (!this.journal(scope, id).trim() && !sec.liveVersionId && !this.proposed(scope, id)) continue;
      rows.push({ scope, id, name: this.name(scope, id), projectId: this.projectOf(scope, id), status: this.status(scope, id), compressedAt: sec.compressedAt, fails: sec.fails, spentToday: this.spentToday(scope, id), ...this.sizes(scope, id) });
    }
    return { settings: this.settings(), spentToday: this.spentToday(), sections: rows };
  }
}
