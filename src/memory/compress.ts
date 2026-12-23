import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { newId } from '../db.js';
import type { Agent, MemoryChange, MemoryRule, MemoryScope, MemoryVersion } from '../types.js';
import { SYSTEM, TeamError, type Team } from '../team.js';
import { entries, entryTag, tailOf } from './journal.js';
import { validate, type Accepted, type PassInput, type Verdict } from './schema.js';
import type { CompressModel } from './model.js';
import { dayStart } from './store.js';

const PROMPTS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'prompts');
/** Least room in the spend limits for a pass to start. */
export const MIN_PASS_USD = 0.05;
/** A full check of every topic, not only of the changed ones, at least this often. */
export const FULL_CHECK_MS = 7 * 86_400_000;
/** An early pass (tail over its limit) at most this often. */
export const EARLY_EVERY_MS = 3 * 3_600_000;
/** A pass waits for the section's agents to finish their turns at most this long, then runs anyway. */
export const DEFER_MAX_MS = 2 * 3_600_000;

export type PassTrigger = 'daily' | 'early' | 'now' | 'review';
export interface PassOutcome { status: 'live' | 'proposed' | 'rejected' | 'budget' | 'stale'; versionId?: string; reason?: string; costUsd: number }

/** The moment of today's slot `HH:MM` in server time. */
export function slotOf(ms: number, hhmm: string): number { const d = new Date(ms); d.setHours(Number(hhmm.slice(0, 2)), Number(hhmm.slice(3, 5)), 0, 0); return d.getTime(); }

/**
 * The daily pass over memory: once a day at `memory.compress_at` for the sections with something new, earlier for a
 * tail over its limit, one section at a time, never over the spend limits and never during a quota pause. The model
 * re-lays the topics and looks after them; its answer is checked in code and taken whole or not at all.
 */
export class MemoryCompressor {
  /** The section a pass is running for, `scope:id`. */
  running: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private deferredSince = new Map<string, number>();
  private budgetToldOn: string | null = null;
  private readonly clock: () => number;
  constructor(private team: Team, private model: CompressModel, private opts: { defaultModel?: string | null; clock?: () => number } = {}) {
    this.clock = opts.clock ?? Date.now;
  }
  private get store() { return this.team.memory; }
  private get db() { return this.team.db; }
  private iso() { return new Date(this.clock()).toISOString(); }
  /** The compressor's time: the server's, or the one a test set. */
  nowMs(): number { return this.clock(); }

  start(everyMs = 60_000) {
    this.stopped = false;
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick().catch((e) => console.warn(`[aya] memory compression failed: ${e instanceof Error ? e.message : String(e)}`)); }, everyMs);
    this.timer.unref();
  }
  stop() { this.stopped = true; if (this.timer) clearInterval(this.timer); this.timer = null; }

  // ------------------------------------------------------------------ when
  /** Room left in the limits for one pass now. */
  room(): number {
    const s = this.store.settings();
    return Math.min(s.maxUsdPass, s.maxUsdDay - this.store.spentToday(undefined, undefined, this.clock()));
  }
  private working(scope: MemoryScope, id: string): boolean {
    if (scope === 'agent') return this.db.get<Agent>('agents', id)?.status === 'working';
    return this.db.query<{ n: number }>("SELECT COUNT(*) n FROM agents WHERE project_id = ? AND status = 'working'", id)[0]!.n > 0;
  }
  /** Owner answers to disputes the next pass has to apply. */
  private pendingAnswers(scope: MemoryScope, id: string): number { return this.store.topics(scope, id).filter((t) => t.disputed?.answer).length; }

  /** Why a section's pass is due now: the daily slot, an early pass for a long tail, or not at all. */
  due(scope: MemoryScope, id: string): 'daily' | 'early' | null {
    const ms = this.clock(); const s = this.store.settings(); const sec = this.store.section(scope, id);
    const journal = this.store.journal(scope, id);
    if (!entries(journal).length && !sec.withdrawn.length) return null;
    if (this.store.awaitingReview(scope, id)) return null;
    const live = this.store.version(sec.liveVersionId);
    const tail = tailOf(journal, live?.consumed);
    const attempted = sec.attemptedAt ? Date.parse(sec.attemptedAt) : 0;
    const fullDue = !!live && live.snapshot.topics.some((t) => !t.redirectTo) && (!sec.lastFullCheckAt || ms - Date.parse(sec.lastFullCheckAt) >= FULL_CHECK_MS);
    const work = tail.length > 0 || sec.withdrawn.length > 0 || this.pendingAnswers(scope, id) > 0 || fullDue;
    const slot = slotOf(ms, s.compressAt);
    if (work && ms >= slot && attempted < slot) return 'daily';
    // the first pass of a section only comes in its slot: a long journal must not start a costly pass at startup
    if (live && tail.reduce((n, e) => n + e.text.length, 0) > s.tailMax && ms - attempted >= EARLY_EVERY_MS) return 'early';
    return null;
  }

  /** No pass at all now: mode full, or the quota pause. */
  paused(): string | null {
    if (this.store.settings().mode === 'full') return 'режим full: память показывается целиком, сжатие выключено';
    if (this.db.setting('quota.hold')) return 'пауза по квоте Claude';
    return null;
  }

  /** Why a pass cannot run now; null: it can. `now`: the owner's «compress now», which waits for nothing. */
  blocked(scope: MemoryScope, id: string, o: { now?: boolean } = {}): string | null {
    const paused = this.paused();
    if (paused) return paused;
    if (this.running) return this.running === `${scope}:${id}` ? 'сжатие этого раздела уже идёт' : 'идёт сжатие другого раздела';
    if (this.store.awaitingReview(scope, id)) return 'ждёт просмотра правил владельцем';
    const sec = this.store.section(scope, id);
    if (!entries(this.store.journal(scope, id)).length && !sec.withdrawn.length) return 'память пуста';
    if (o.now && this.working(scope, id)) return 'у агентов раздела идёт ход';
    if (this.room() < MIN_PASS_USD) return 'исчерпан лимит расхода на сжатие за день';
    return null;
  }

  private sections(): [MemoryScope, string][] {
    return [
      ...this.db.query<{ id: string }>('SELECT id FROM projects ORDER BY created_at, id').map((r) => ['project', r.id] as [MemoryScope, string]),
      ...this.db.query<{ id: string }>('SELECT id FROM agents ORDER BY created_at, id').map((r) => ['agent', r.id] as [MemoryScope, string]),
    ];
  }

  /** One look at every section: the due ones are compressed, one after another. */
  async tick(): Promise<PassOutcome[]> {
    const out: PassOutcome[] = [];
    if (this.running || this.stopped) return out;
    const s = this.store.settings();
    if (s.mode === 'full' || this.db.setting('quota.hold')) return out;
    const review: string[] = [];
    try {
      for (const [scope, id] of this.sections()) {
        if (this.stopped || this.db.setting('quota.hold')) break;
        const key = `${scope}:${id}`;
        const why = this.due(scope, id); if (!why) { this.deferredSince.delete(key); continue; }
        if (!this.working(scope, id)) this.deferredSince.delete(key);
        else {
          const since = this.deferredSince.get(key) ?? this.clock();
          this.deferredSince.set(key, since);
          // the result only changes the system prompt of new sessions, applied in one go: waiting has a limit
          if (this.clock() - since < DEFER_MAX_MS) continue;
        }
        if (this.room() < MIN_PASS_USD) { this.tellBudget(); break; }
        const r = await this.run(scope, id, { trigger: why });
        this.deferredSince.delete(key);
        out.push(r);
        if (r.status === 'proposed') review.push(this.store.name(scope, id));
        if (r.status === 'budget') break;
      }
    } finally {
      if (review.length) this.tellReview(review);
    }
    return out;
  }

  /** The owner's «compress now»: the same pass, at once. */
  async compressNow(scope: MemoryScope, id: string): Promise<PassOutcome> {
    this.store.owner(scope, id);
    const why = this.blocked(scope, id, { now: true });
    if (why) throw new TeamError(why, 409);
    this.deferredSince.delete(`${scope}:${id}`);
    const r = await this.run(scope, id, { trigger: 'now' });
    if (r.status === 'proposed') this.tellReview([this.store.name(scope, id)]);
    return r;
  }

  private tellReview(names: string[]) {
    this.team.emit({ type: 'memory.review_needed', actor: SYSTEM, summary: `Память сжата впервые, посмотри правила (один раз на раздел): ${names.join(', ')}`, payload: { sections: names } });
  }
  private tellBudget() {
    const day = dayStart(this.clock());
    if (this.budgetToldOn === day) return;
    this.budgetToldOn = day;
    const s = this.store.settings();
    this.team.emit({ type: 'memory.budget_exhausted', actor: SYSTEM, summary: `Лимит расхода на сжатие памяти исчерпан ($${this.store.spentToday(undefined, undefined, this.clock()).toFixed(2)} из $${s.maxUsdDay} за день): остальные разделы ждут`, payload: { limit: s.maxUsdDay } });
  }

  // ------------------------------------------------------------------ the pass
  /** What a pass is given: the topics it starts from, the tail, the owner's answers and what he put back. */
  input(scope: MemoryScope, id: string, base: MemoryVersion | null, ms: number): PassInput {
    const s = this.store.settings(); const sec = this.store.section(scope, id);
    const topics = base?.snapshot.topics ?? [];
    const tail = tailOf(this.store.journal(scope, id), base?.consumed);
    const live = topics.filter((t) => !t.redirectTo);
    const changedSince = sec.compressedAt ?? '';
    const mentioned = new Set<string>();
    for (const e of tail) {
      const tag = entryTag(e.text)?.toLowerCase();
      for (const t of live) if (tag === t.slug || tag === t.title.toLowerCase() || e.text.toLowerCase().includes(t.slug)) mentioned.add(t.slug);
    }
    const full = !base || !sec.lastFullCheckAt || ms - Date.parse(sec.lastFullCheckAt) >= FULL_CHECK_MS;
    const journalNow = entries(this.store.journal(scope, id));
    const texts = new Map<string, string>([...sec.withdrawn.map((w) => [w.hash, w.text] as const), ...journalNow.map((e) => [e.hash, e.text] as const)]);
    const hops = new Map(topics.filter((t) => t.redirectTo).map((t) => [t.slug, t.redirectTo!]));
    const follow = (x: string) => { for (let i = 0; i < 5 && hops.has(x); i++) x = hops.get(x)!; return x; };
    const entriesOf = (slug: string) => [...new Map([
      ...Object.entries(base?.consumed ?? {}).filter(([h, to]) => texts.has(h) && follow(to) === slug).map(([h]) => [h, { hash: h, text: texts.get(h)! }] as const),
      // entries withdrawn from the topic, including one withdrawn while the last pass ran (no longer in `consumed`)
      ...sec.withdrawn.filter((w) => w.to !== 'superseded' && w.to !== 'rule' && follow(w.to) === slug).map((w) => [w.hash, { hash: w.hash, text: w.text }] as const),
    ]).values()];
    return {
      section: { scope, name: this.store.name(scope, id) },
      today: new Date(ms).toISOString().slice(0, 10),
      first_pass: !base,
      full_check: full,
      changed_topics: live.filter((t) => t.updatedAt > changedSince || mentioned.has(t.slug)).map((t) => t.slug),
      topics: live.map((t) => ({ slug: t.slug, title: t.title, summary: t.summary, place: t.place, pin: t.pin, text: t.text, disputed: t.disputed,
        // the entries of a topic of several entries: a removal there must name which of them its text came from
        ...((list) => (list.length > 1 ? { entries: list } : {}))(entriesOf(t.slug)) })),
      redirects: topics.filter((t) => t.redirectTo).map((t) => ({ from: t.slug, to: t.redirectTo! })),
      tail: tail.map((e) => ({ hash: e.hash, date: e.date, text: e.text })),
      withdrawn: sec.withdrawn.map((w) => ({ hash: w.hash, text: w.text, to: w.to, at: w.at })),
      rules_approved: this.store.rules(scope, id, ['approved']).map((r) => ({ id: r.id, text: r.text })),
      rules_removed: this.store.rules(scope, id, ['removed']).slice(-50).map((r) => r.text),
      dispute_answers: live.filter((t) => t.disputed?.answer).map((t) => ({ topic: t.slug, choice: t.disputed!.answer!.choice, note: t.disputed!.answer!.note })),
      restored_changes: this.db.all<MemoryChange>('memory_changes', 'scope = ? AND owner_id = ? AND restored_at IS NOT NULL ORDER BY restored_at DESC LIMIT 50', scope, id)
        .map((c) => ({ kind: c.kind, topic: c.topic, before: c.kind === 'merged' ? '' : c.before, after: c.after, restored_at: c.restoredAt!, from: c.fromHashes ?? [] })),
      limits: { body_max: scope === 'project' ? s.bodyMaxProject : s.bodyMaxAgent, index_max: s.indexMax },
    };
  }

  private system(): string { return fs.readFileSync(path.join(PROMPTS, 'memory-compress.md'), 'utf8'); }
  private prompt(input: PassInput): string {
    return `Раздел памяти: ${input.section.name}. Входные данные прохода (JSON):\n\n${JSON.stringify(input, null, 1)}\n\nОтветь одним JSON-объектом строго по схеме.`;
  }

  /**
   * One pass over a section, from `base` (the live version by default; the proposed one when the owner confirmed old
   * rules). Attempt 1; if the body is over its limit, attempt 2 asked to shorten it. Whatever fails a check is
   * recorded as a rejected version and changes nothing else.
   */
  async run(scope: MemoryScope, id: string, o: { base?: MemoryVersion | null; trigger: PassTrigger }): Promise<PassOutcome> {
    const key = `${scope}:${id}`;
    if (this.running) throw new TeamError('сжатие уже идёт', 409);
    this.running = key;
    try { return await this.pass(scope, id, o); } finally { this.running = null; }
  }

  private async pass(scope: MemoryScope, id: string, o: { base?: MemoryVersion | null; trigger: PassTrigger }): Promise<PassOutcome> {
    const { store } = this; const s = store.settings();
    const sec0 = store.section(scope, id);
    const base = o.base !== undefined ? o.base : store.version(sec0.liveVersionId);
    const startMs = this.clock();
    const input = this.input(scope, id, base, startMs);
    let room = this.room();
    if (room < MIN_PASS_USD) { this.tellBudget(); return { status: 'budget', reason: 'лимит расхода', costUsd: 0 }; }
    store.updateSection(scope, id, { attemptedAt: this.iso() });
    const model = s.compressModel || this.opts.defaultModel || null;
    const norm = (t: string) => t.replace(/\s+/g, ' ').trim().toLowerCase();
    const ruleTexts = new Set(store.rules(scope, id, ['proposed', 'approved']).map((r) => norm(r.text)));
    const removedRules = store.rules(scope, id, ['removed']);
    const removedRuleTexts = new Set(removedRules.map((r) => norm(r.text)));
    const declinedConflicts = removedRules.filter((r) => r.replaces).map((r) => ({ ruleId: r.replaces!, sourceHash: r.sourceHash, text: r.text }));
    const ctx = () => ({ input, current: base?.snapshot.topics ?? [], consumedBase: base?.consumed ?? {}, entryTexts: new Map([...store.section(scope, id).withdrawn.map((w) => [w.hash, w.text] as const), ...entries(store.journal(scope, id)).map((e) => [e.hash, e.text] as const)]), journalHashes: new Set(entries(store.journal(scope, id)).map((e) => e.hash)), ruleTexts, removedRuleTexts, declinedConflicts, now: this.iso() });
    const system = this.system();
    let cost = 0; const notes: string[] = [];

    const r1 = await this.model.run({ system, prompt: this.prompt(input), model, maxBudgetUsd: room });
    cost += r1.costUsd;
    if (r1.budget) return this.reject(scope, id, base, model, cost, 'budget', r1.error ?? 'лимит расхода', notes);
    let verdict: Verdict = r1.output == null ? { ok: false, code: 'schema', detail: r1.error ?? 'ответа нет' } : validate(r1.output, ctx());
    if (!verdict.ok) return this.reject(scope, id, base, model, cost, verdict.code, verdict.detail, notes);
    let result: Accepted = verdict.result;
    if (result.bodyChars > input.limits.body_max) {
      room = Math.min(s.maxUsdPass - cost, s.maxUsdDay - store.spentToday(undefined, undefined, this.clock()) - cost);
      if (room >= MIN_PASS_USD) {
        const retry: PassInput = { ...input, retry: { body_chars: result.bodyChars, body_max: input.limits.body_max } };
        const r2 = await this.model.run({ system, prompt: this.prompt(retry), model, maxBudgetUsd: room });
        cost += r2.costUsd;
        verdict = r2.output == null ? { ok: false, code: 'schema', detail: r2.error ?? 'ответа нет' } : validate(r2.output, { ...ctx(), input: retry });
        if (verdict.ok) result = verdict.result;
        else notes.push(`вторая попытка (сократить основное) не принята: ${verdict.code}`);
      } else notes.push('на вторую попытку не хватило лимита расхода');
      if (result.bodyChars > input.limits.body_max) notes.push(`основное больше лимита: ${result.bodyChars} из ${input.limits.body_max} знаков`);
    }
    if (result.indexCount > input.limits.index_max) notes.push(`тем в индексе больше лимита: ${result.indexCount} из ${input.limits.index_max}`);
    // the base moved during the pass (the owner restored a version, say): the result is about a state that is gone
    const sec = store.section(scope, id);
    const baseNow = o.base !== undefined ? store.version(base?.id)?.status : sec.liveVersionId === (base?.id ?? null) ? 'ok' : 'moved';
    if (baseNow === 'moved' || baseNow === 'superseded' || baseNow === 'rejected') return this.reject(scope, id, base, model, cost, 'stale', 'основа прохода сменилась, пока он шёл', notes);
    // the owner changed the base in place while the pass ran (a pin, an answer to a dispute, a rule taken away, which
    // puts its entry back in the tail): the result was computed without it, and would drop it
    const fresh = base ? store.version(base.id) : null;
    if (base && fresh && (JSON.stringify(fresh.snapshot) !== JSON.stringify(base.snapshot) || JSON.stringify(fresh.consumed) !== JSON.stringify(base.consumed))) return this.reject(scope, id, base, model, cost, 'stale', 'владелец изменил память, пока шёл проход', notes);
    return this.apply(scope, id, base, input, result, model, cost, notes);
  }

  private reject(scope: MemoryScope, id: string, base: MemoryVersion | null, model: string | null, cost: number, code: string, detail: string, notes: string[]): PassOutcome {
    const { store } = this; const at = this.iso();
    const v: MemoryVersion = { id: newId('mv'), scope, ownerId: id, createdAt: at, by: 'model', status: 'rejected', baseVersionId: base?.id ?? null, snapshot: { topics: [] }, consumed: {}, rejectReason: `${code}: ${detail}`.slice(0, 1000), model, costUsd: cost, notes: notes.length ? notes : null };
    // a pass cut by the spend limit, or overtaken by the owner, is not the model's failure
    const counts = code !== 'budget' && code !== 'stale';
    const fails = store.section(scope, id).fails + (counts ? 1 : 0);
    this.db.tx(() => { this.db.insert('memory_versions', v); if (counts) store.updateSection(scope, id, { fails }); });
    const projectId = store.projectOf(scope, id);
    this.team.emit({ type: 'memory.compress_rejected', projectId, actor: SYSTEM, summary: `Сжатие памяти не принято (${store.name(scope, id)}): ${code}: ${detail.slice(0, 200)}`, payload: { scope, id, versionId: v.id, code, fails } });
    if (counts && fails >= 2) this.team.emit({ type: 'memory.compress_failed', projectId, actor: SYSTEM, summary: `Сжатие памяти не принято ${fails} раза подряд (${store.name(scope, id)}): ${code}. Память видна по последней принятой версии`, payload: { scope, id, code, fails } });
    if (code === 'budget') this.tellBudget();
    return { status: code === 'budget' ? 'budget' : code === 'stale' ? 'stale' : 'rejected', versionId: v.id, reason: `${code}: ${detail}`, costUsd: cost };
  }

  /** Stores an accepted pass in one transaction. Before the owner looked at the rules it is only a proposal. */
  private apply(scope: MemoryScope, id: string, base: MemoryVersion | null, input: PassInput, r: Accepted, model: string | null, cost: number, notes: string[]): PassOutcome {
    const { store, db } = this; const at = this.iso();
    const sec = store.section(scope, id);
    const firstPass = !sec.rulesReviewedAt;
    const journal = new Set(entries(store.journal(scope, id)).map((e) => e.hash));
    const merged = new Map(r.merges.flatMap((m) => m.from.map((f) => [f, m.to] as const)));
    const deleted = new Set(r.deleted);
    // what earlier versions used stays used while its entry is in the journal; its topic follows merges
    const consumed: Record<string, string> = {};
    for (const [h, to] of Object.entries(base?.consumed ?? {})) {
      if (!journal.has(h)) continue;
      let t = to; for (let i = 0; i < 5 && merged.has(t); i++) t = merged.get(t)!;
      consumed[h] = deleted.has(t) ? 'superseded' : t;
    }
    // entries the owner took out of the journal while the pass ran: not used, and what came from them goes next pass
    const goneMidPass: { hash: string; text: string; to: string }[] = [];
    for (const [h, to] of Object.entries(r.consumed)) {
      if (journal.has(h)) { consumed[h] = to; continue; }
      if (to !== 'superseded' && to !== 'rule') goneMidPass.push({ hash: h, text: input.tail.find((e) => e.hash === h)?.text ?? '', to });
    }
    const handled = new Set(input.withdrawn.map((w) => w.hash));
    const withdrawn = [...sec.withdrawn.filter((w) => !handled.has(w.hash)), ...goneMidPass.filter((g) => !sec.withdrawn.some((w) => w.hash === g.hash)).map((g) => ({ ...g, at }))];
    const v: MemoryVersion = { id: newId('mv'), scope, ownerId: id, createdAt: at, by: 'model', status: firstPass ? 'proposed' : 'live', baseVersionId: base?.id ?? null, snapshot: { topics: r.topics }, consumed, rejectReason: null, model, costUsd: cost, notes: notes.length ? notes : null };
    const before = new Map((base?.snapshot.topics ?? []).map((t) => [t.slug, t]));
    db.tx(() => {
      if (!firstPass) {
        if (sec.liveVersionId) db.update('memory_versions', sec.liveVersionId, { status: 'superseded' });
        if (base && base.id !== sec.liveVersionId && base.status === 'proposed') db.update('memory_versions', base.id, { status: 'superseded' });
      }
      db.insert('memory_versions', v);
      for (const rule of r.rulesNew.filter((x) => journal.has(x.sourceHash))) db.insert('memory_rules', { id: newId('mr'), scope, ownerId: id, text: rule.text, status: firstPass ? 'proposed' : 'approved', sourceHash: rule.sourceHash, origin: 'model', replaces: null, versionId: v.id, createdAt: at, decidedAt: firstPass ? null : at } satisfies MemoryRule);
      for (const rc of r.ruleConflicts) db.insert('memory_rules', { id: newId('mr'), scope, ownerId: id, text: rc.new_text, status: 'proposed', sourceHash: rc.source_ref.startsWith('entry:') ? rc.source_ref.slice(6) : null, origin: 'model', replaces: rc.rule_id, versionId: v.id, createdAt: at, decidedAt: null } satisfies MemoryRule);
      const change = (c: Omit<MemoryChange, 'id' | 'versionId' | 'scope' | 'ownerId' | 'createdAt' | 'restoredAt' | 'fromHashes'> & { fromHashes?: string[] }) => db.insert('memory_changes', { id: newId('mc'), versionId: v.id, scope, ownerId: id, ...c, fromHashes: c.fromHashes ?? [], createdAt: at, restoredAt: null } satisfies MemoryChange);
      for (const c of r.changes) change({ kind: c.kind, topic: c.topic, before: c.before, after: c.after, reason: c.reason, sourceRef: c.source_ref, fromHashes: c.from_hashes });
      for (const m of r.merges) for (const f of m.from) { const old = before.get(f); change({ kind: 'merged', topic: f, before: JSON.stringify(old ? { ...old, redirectTo: null } : { slug: f }), after: m.to, reason: m.reason, sourceRef: `topic:${m.to}` }); }
      for (const d of r.disputes) change({ kind: 'disputed', topic: d.topic, before: d.a.text, after: d.b.text, reason: d.question, sourceRef: d.a.source_ref });
      if (!firstPass) store.writeTopics(scope, id, r.topics);
      store.updateSection(scope, id, { ...(firstPass ? {} : { liveVersionId: v.id }), compressedAt: at, fails: 0, withdrawn, ...(input.full_check ? { lastFullCheckAt: at } : {}) });
    });
    const projectId = store.projectOf(scope, id); const name = store.name(scope, id);
    this.team.emit({ type: 'memory.compressed', projectId, actor: SYSTEM, summary: `Память сжата (${name})${firstPass ? ', ждёт просмотра правил' : ''}: тем ${r.topics.filter((t) => !t.redirectTo).length}, основное ${r.bodyChars} знаков, учтено новых записей ${Object.keys(r.consumed).length}, $${cost.toFixed(2)}`, payload: { scope, id, versionId: v.id, proposed: firstPass, costUsd: cost } });
    if (!firstPass && r.disputes.length) this.team.emit({ type: 'memory.dispute', projectId, actor: SYSTEM, summary: `В памяти спорные темы, нужен твой ответ (${name}): ${r.disputes.map((d) => d.topic).join(', ')}`, payload: { scope, id, topics: r.disputes.map((d) => d.topic) } });
    if (!firstPass && r.ruleConflicts.length) this.team.emit({ type: 'memory.dispute', projectId, actor: SYSTEM, summary: `Новая запись памяти противоречит утверждённому правилу, реши, какое оставить (${name})`, payload: { scope, id, rules: r.ruleConflicts.map((c) => c.rule_id) } });
    const limits = notes.filter((n) => n.includes('больше лимита'));
    if (limits.length) this.team.emit({ type: 'memory.limit', projectId, actor: SYSTEM, summary: `Память больше лимита (${name}): ${limits.join('; ')}. Закрепи лишнее в индексе или подними лимит`, payload: { scope, id, notes: limits } });
    return { status: firstPass ? 'proposed' : 'live', versionId: v.id, costUsd: cost };
  }
}

