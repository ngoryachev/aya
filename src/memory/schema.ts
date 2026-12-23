import { z } from 'zod';
import type { MemoryDispute, MemoryTopic } from '../types.js';

// ------------------------------------------------------------------ the answer of a pass, as the model must give it
const SLUG = /^[a-z0-9][a-z0-9-]{0,47}$/;
const slug = z.string().regex(SLUG);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
/** Where a change comes from: an entry of the journal, a topic, or an entry the owner took out of the journal. */
const sourceRef = z.string().regex(/^(entry:[0-9a-f]{64}|topic:[a-z0-9][a-z0-9-]{0,47}|withdrawn:[0-9a-f]{64})$/);
const line = (max: number) => z.string().trim().min(1).max(max).refine((s) => !/\n/.test(s), 'одна строка');
const version = z.object({ text: z.string().trim().min(1).max(4000), source_ref: sourceRef }).strict();

/** A topic of the result: omitted fields keep the current value; a new slug needs all four. */
export const topicOut = z.object({
  slug, title: line(80).optional(), summary: line(160).optional(),
  place: z.enum(['body', 'index']).optional(), text: z.string().trim().min(1).max(20_000).optional(),
}).strict();

export const compressAnswer = z.object({
  // compression
  topics: z.array(topicOut).max(200),
  consumed: z.array(z.object({ hash, to: z.union([slug, z.literal('superseded'), z.literal('rule')]) }).strict()).max(2000),
  rules_new: z.array(z.object({ text: z.string().trim().min(1).max(1000), source_hash: hash }).strict()).max(50),
  // topic care
  changes: z.array(z.object({
    kind: z.enum(['removed', 'resolved']), topic: slug, before: z.string().trim().min(1).max(4000),
    after: z.string().max(4000), reason: z.string().trim().min(1).max(500), source_ref: sourceRef,
    /** The entries the removed text came from (hashes of entries used in this topic before). */
    from: z.array(hash).max(50).optional(),
  }).strict()).max(200),
  merges: z.array(z.object({ from: z.array(slug).min(1).max(10), to: slug, reason: z.string().trim().min(1).max(500) }).strict()).max(50),
  disputes: z.array(z.object({ topic: slug, question: line(300), a: version, b: version }).strict()).max(20),
  /** Disputed topics the owner's answer was applied to. */
  answers_applied: z.array(slug).max(20),
  rule_conflicts: z.array(z.object({
    rule_id: z.string().min(1), new_text: z.string().trim().min(1).max(1000), source_ref: sourceRef, reason: z.string().trim().min(1).max(500),
  }).strict()).max(20),
}).strict();
export type CompressAnswer = z.infer<typeof compressAnswer>;

/** The JSON schema the model's structured output is held to. */
export const COMPRESS_JSON_SCHEMA = z.toJSONSchema(compressAnswer, { io: 'input' }) as Record<string, unknown>;

// ------------------------------------------------------------------ what a pass is given
export interface PassInput {
  section: { scope: 'project' | 'agent'; name: string };
  today: string;
  first_pass: boolean;
  full_check: boolean;
  changed_topics: string[];
  topics: { slug: string; title: string; summary: string; place: 'body' | 'index'; pin: 'body' | 'index' | null; text: string; disputed: MemoryDispute | null }[];
  redirects: { from: string; to: string }[];
  tail: { hash: string; date: string | null; text: string }[];
  /** `at`: when the owner took the entry out. */
  withdrawn: { hash: string; text: string; to: string; at?: string }[];
  rules_approved: { id: string; text: string }[];
  /** Rules the owner took away: not to be proposed again. */
  rules_removed: string[];
  dispute_answers: { topic: string; choice: 'a' | 'b' | 'both'; note: string }[];
  /** `from`: the entries the restored text came from, as recorded when the pass removed it. */
  restored_changes: { kind: string; topic: string; before: string; after: string; restored_at: string; from?: string[] }[];
  limits: { body_max: number; index_max: number };
  retry?: { body_chars: number; body_max: number };
}

export interface ValidateCtx {
  input: PassInput;
  /** The topics the pass started from, redirects included, as stored. */
  current: MemoryTopic[];
  /** Hashes of the journal as it is now. */
  journalHashes: Set<string>;
  /** What each entry went into, in the version the pass started from: the provenance of the topics' text. */
  consumedBase?: Record<string, string>;
  /** Texts of the entries by hash (the journal and the withdrawn ones): to tell which entry a removed text came from. */
  entryTexts?: Map<string, string>;
  /** Texts of the section's approved and proposed rules, normalized. */
  ruleTexts: Set<string>;
  /** Texts of the rules the owner took away, normalized: one proposed again is not a rule. */
  removedRuleTexts?: Set<string>;
  now: string;
}

export interface Accepted {
  /** Every topic after the pass, redirect rows included, pins and disputes applied. */
  topics: MemoryTopic[];
  /** What each input tail entry went into. */
  consumed: Record<string, string>;
  rulesNew: { text: string; sourceHash: string }[];
  /** `from_hashes`: where the removed text came from: given by the model, or the only entry of the topic. */
  changes: (CompressAnswer['changes'][number] & { from_hashes: string[] })[];
  merges: CompressAnswer['merges'];
  disputes: CompressAnswer['disputes'];
  ruleConflicts: CompressAnswer['rule_conflicts'];
  /** Topics dropped whole by a `removed` change with an empty `after`. */
  deleted: string[];
  bodyChars: number;
  indexCount: number;
}

export type Verdict = { ok: true; result: Accepted } | { ok: false; code: string; detail: string };

const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
/**
 * Whether a restored text came from a withdrawn entry. The provenance recorded with the change decides when there is
 * one. Without it (several entries in the topic and the model named none), only a word-for-word match counts: the
 * entry's text, without its date and tag, is in the restored text or the other way round. Similar wording is not enough.
 */
/** Word stems: the first five letters of each word of three letters or more (ё read as е). */
const stems = (text: string) => new Set((text.toLowerCase().replace(/ё/g, 'е').match(/[\p{L}\p{N}]{3,}/gu) ?? []).map((w) => w.slice(0, 5)));
const entryBody = (text: string) => text.replace(/^- \d{4}-\d{2}-\d{2}(?: \[[^\]\n]*\])?: /, '');
/**
 * Which of a topic's entries a removed text came from, when the model did not say: every entry that put into it
 * something of its own, i.e. the text has a word stem found in that entry and in no other entry of the topic. Words the
 * topic's facts share (its subject) prove nothing; a line joining two facts names both entries. Recorded once, when
 * the pass removes the text; nothing found records nothing.
 */
export function sourcesOf(removed: string, candidates: { hash: string; text: string }[]): string[] {
  const line = stems(removed); if (!line.size) return [];
  const sets = candidates.map((c) => ({ hash: c.hash, s: stems(entryBody(c.text)) }));
  return sets.filter((c) => [...c.s].some((t) => line.has(t) && !sets.some((o) => o !== c && o.s.has(t)))).map((c) => c.hash);
}
/**
 * Which of a topic's entries a removed text came from, when the model did not say: the entry that shares the most
 * word stems with it, only if it shares at least half of the text's stems and clearly more than any other entry of the
 * topic. Facts of one topic share their subject words, so the decision is relative to the topic's other entries; a tie
 * or a weak match records nothing. Recorded once, when the pass removes the text.
 */
export function likelySource(removed: string, candidates: { hash: string; text: string }[]): string[] {
  const s = stems(removed); if (!s.size) return [];
  const scored = candidates.map((c) => { const e = stems(entryBody(c.text)); let n = 0; for (const t of s) if (e.has(t)) n++; return { hash: c.hash, score: n / s.size }; })
    .sort((a, b) => b.score - a.score);
  const [best, next] = scored;
  if (!best || best.score < 0.5 || (next && next.score >= best.score)) return [];
  return [best.hash];
}
export function restoredFrom(r: { before: string; from?: string[] }, w: { hash: string; text: string }): boolean {
  if (r.from?.length) return r.from.includes(w.hash);
  const a = norm(r.before); const b = norm(entryBody(w.text));
  return !!a && !!b && (a.includes(b) || b.includes(a));
}
const fail = (code: string, detail: string): Verdict => ({ ok: false, code, detail: detail.slice(0, 500) });

/** Body characters of a set of topics: the text of the live topics shown in full. */
export const bodyChars = (topics: MemoryTopic[]) => topics.filter((t) => !t.redirectTo && t.place === 'body').reduce((n, t) => n + t.text.length, 0);

/**
 * Checks the model's answer against what the pass was given; the first failed check rejects the whole answer. The
 * accepted result is the full set of topics after it, ready to be stored.
 */
export function validate(raw: unknown, ctx: ValidateCtx): Verdict {
  if (raw === undefined || raw === null) return fail('schema', 'ответа нет');
  const parsed = compressAnswer.safeParse(raw);
  if (!parsed.success) return fail('schema', parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  const a = parsed.data; const { input } = ctx;
  const live = new Map(ctx.current.filter((t) => !t.redirectTo).map((t) => [t.slug, t]));
  const redirects = new Set(ctx.current.filter((t) => t.redirectTo).map((t) => t.slug));
  const tailHashes = new Set(input.tail.map((t) => t.hash));
  const tailDate = new Map(input.tail.map((t) => [t.hash, t.date]));
  const withdrawn = new Map(input.withdrawn.map((w) => [w.hash, w]));

  // ---- topics
  const given = new Map<string, z.infer<typeof topicOut>>();
  for (const t of a.topics) {
    if (given.has(t.slug)) return fail('duplicate_slug', t.slug);
    if (redirects.has(t.slug)) return fail('redirect_slug', t.slug);
    if (!live.has(t.slug) && !(t.title && t.summary && t.place && t.text)) return fail('topic_new_incomplete', t.slug);
    given.set(t.slug, t);
  }
  // ---- merges
  const mergedFrom = new Map<string, string>();
  for (const m of a.merges) {
    for (const f of m.from) {
      if (!live.has(f)) return fail('merge', `${f}: такой темы нет`);
      if (f === m.to) return fail('merge', `${f} сливается сам в себя`);
      if (mergedFrom.has(f)) return fail('merge', `${f} в двух слияниях`);
      mergedFrom.set(f, m.to);
    }
  }
  for (const m of a.merges) {
    if (redirects.has(m.to) || mergedFrom.has(m.to)) return fail('merge', `${m.to}: цель слияния сама слита`);
    if (!given.has(m.to) && !live.has(m.to)) return fail('merge', `${m.to}: цели слияния нет среди тем`);
  }
  // ---- whole topics dropped by a change
  const deleted = new Set<string>();
  for (const c of a.changes) if (c.kind === 'removed' && !c.after.trim() && live.has(c.topic) && !given.has(c.topic) && !mergedFrom.has(c.topic)) deleted.add(c.topic);
  for (const [s] of live) {
    const inTopics = given.has(s); const inMerge = mergedFrom.has(s);
    if (inTopics && inMerge) return fail('topic_lost', `${s}: и в topics, и в слиянии`);
    if (!inTopics && !inMerge && !deleted.has(s)) return fail('topic_lost', s);
  }
  // ---- the resulting set
  const out = new Map<string, MemoryTopic>();
  for (const [s, cur] of live) {
    if (mergedFrom.has(s) || deleted.has(s)) continue;
    const g = given.get(s)!;
    const changed = (g.title !== undefined && g.title !== cur.title) || (g.summary !== undefined && g.summary !== cur.summary) || (g.place !== undefined && g.place !== cur.place) || (g.text !== undefined && g.text !== cur.text);
    out.set(s, { ...cur, title: g.title ?? cur.title, summary: g.summary ?? cur.summary, place: g.place ?? cur.place, text: g.text ?? cur.text, updatedAt: changed ? ctx.now : cur.updatedAt });
  }
  for (const [s, g] of given) if (!live.has(s)) out.set(s, { slug: s, title: g.title!, summary: g.summary!, place: g.place!, text: g.text!, pin: null, redirectTo: null, disputed: null, updatedAt: ctx.now });
  // ---- pins
  for (const [s, cur] of live) {
    if (!cur.pin) continue;
    if (mergedFrom.has(s) || deleted.has(s)) return fail('pin', `${s} закреплена владельцем: её нельзя сливать или удалять`);
    if (out.get(s)!.place !== cur.pin) return fail('pin', `${s} закреплена владельцем: место ${cur.pin}`);
  }
  for (const m of a.merges) if (live.get(m.to)?.pin) return fail('pin', `${m.to} закреплена владельцем: в неё нельзя сливать`);
  // ---- rules: a text equal to a rule there is is dropped silently; one the owner took away is no rule at all
  const rulesNew: Accepted['rulesNew'] = []; const seenRules = new Set(ctx.ruleTexts);
  const removedRules = ctx.removedRuleTexts ?? new Set<string>();
  /** Entries whose rule exists after the pass: new, or the same as one there is. */
  const ruleHashes = new Set<string>();
  for (const r of a.rules_new) {
    if (!tailHashes.has(r.source_hash)) return fail('rules', `правило не из новых записей: ${r.text.slice(0, 80)}`);
    if (removedRules.has(norm(r.text)) && !seenRules.has(norm(r.text))) continue;
    ruleHashes.add(r.source_hash);
    if (seenRules.has(norm(r.text))) continue;
    seenRules.add(norm(r.text)); rulesNew.push({ text: r.text, sourceHash: r.source_hash });
  }
  // ---- consumed: exactly the input tail
  const consumed: Record<string, string> = {};
  for (const c of a.consumed) {
    if (!tailHashes.has(c.hash)) return fail('unknown_hash', c.hash);
    if (c.hash in consumed) return fail('duplicate_hash', c.hash);
    // an entry whose rule the owner took away would be in no rule, no topic and no tail: it would vanish
    if (c.to === 'rule' && !ruleHashes.has(c.hash)) return fail('consumed_target', `${c.hash.slice(0, 12)} → rule: ${a.rules_new.some((r) => r.source_hash === c.hash) ? 'такое правило владелец снял, запись должна попасть в тему' : 'правила из этой записи нет'}`);
    if (c.to !== 'rule' && c.to !== 'superseded' && !out.has(c.to)) return fail('consumed_target', `${c.hash.slice(0, 12)} → ${c.to}`);
    consumed[c.hash] = c.to;
  }
  const missing = input.tail.filter((t) => !(t.hash in consumed));
  if (missing.length) return fail('tail_unaccounted', `${missing.length} записей не учтены, например: ${missing[0]!.text.slice(0, 120)}`);
  const approved = new Set(input.rules_approved.map((r) => r.id));
  for (const rc of a.rule_conflicts) if (!approved.has(rc.rule_id)) return fail('rules', `нет такого утверждённого правила: ${rc.rule_id}`);
  // ---- where each change comes from
  const refOk = (ref: string) => {
    const [kind, v] = [ref.slice(0, ref.indexOf(':')), ref.slice(ref.indexOf(':') + 1)];
    if (kind === 'entry') return ctx.journalHashes.has(v);
    if (kind === 'withdrawn') return withdrawn.has(v);
    return live.has(v) || out.has(v) || redirects.has(v);
  };
  for (const c of a.changes) if (!refOk(c.source_ref)) return fail('source_ref', `${c.topic}: ${c.source_ref}`);
  for (const d of a.disputes) for (const v of [d.a, d.b]) if (!refOk(v.source_ref)) return fail('source_ref', `${d.topic}: ${v.source_ref}`);
  for (const rc of a.rule_conflicts) if (!refOk(rc.source_ref)) return fail('source_ref', `${rc.rule_id}: ${rc.source_ref}`);
  for (const c of a.changes) {
    const t = live.get(c.topic);
    if (!t) return fail('change_topic', c.topic);
    if (!norm(t.text).includes(norm(c.before))) return fail('change_before', `${c.topic}: «${c.before.slice(0, 80)}» нет в тексте темы`);
  }
  const hops = new Map(input.redirects.map((r) => [r.from, r.to]));
  /** A slug as it is now, after the merges that moved it. */
  const follow = (slug: string) => { let x = slug; for (let i = 0; i < 5 && hops.has(x); i++) x = hops.get(x)!; return x; };
  // ---- where the removed text came from: entries used in that topic before; without it, the topic's only entry
  const base = ctx.consumedBase ?? {};
  const entriesOf = (topic: string) => Object.entries(base).filter(([h, to]) => follow(to) === topic && ctx.journalHashes.has(h) || follow(to) === topic && withdrawn.has(h)).map(([h]) => h);
  const changes: Accepted['changes'] = [];
  for (const c of a.changes) {
    const own = entriesOf(c.topic);
    if (c.from) for (const h of c.from) if (!own.includes(h)) return fail('change_from', `${c.topic}: запись ${h.slice(0, 12)} не попадала в эту тему`);
    const guess = () => sourcesOf(c.before, own.filter((h) => ctx.entryTexts?.has(h)).map((h) => ({ hash: h, text: ctx.entryTexts!.get(h)! })));
    changes.push({ ...c, from_hashes: c.from ? [...new Set(c.from)] : own.length === 1 ? own : guess() });
  }
  // ---- what the owner put back is not taken away again without a newer refutation
  for (const r of input.restored_changes) {
    if (r.kind === 'merged') {
      const again = a.merges.find((m) => m.from.includes(r.topic) && m.to === r.after);
      if (again) return fail('repeat_restored', `${r.topic} → ${r.after}: владелец отменил это слияние ${r.restored_at.slice(0, 10)}`);
      continue;
    }
    for (const c of a.changes) {
      if (c.topic !== r.topic) continue;
      const x = norm(c.before); const y = norm(r.before);
      if (!x.includes(y) && !y.includes(x)) continue;
      // the owner taking out, after the restore, the very entry the restored text came from (as recorded when the
      // pass removed it) is his own newer word against it; any other withdrawn entry refutes nothing here
      const w = c.source_ref.startsWith('withdrawn:') ? withdrawn.get(c.source_ref.slice(10)) : undefined;
      if (w && w.at && w.at >= r.restored_at && restoredFrom(r, w)) continue;
      const h = c.source_ref.startsWith('entry:') ? c.source_ref.slice(6) : null;
      const date = h && tailHashes.has(h) ? tailDate.get(h) : null;
      if (!date || date < r.restored_at.slice(0, 10)) return fail('repeat_restored', `${c.topic}: владелец вернул это ${r.restored_at.slice(0, 10)}, новой записи, которая это опровергает, нет`);
    }
  }
  // ---- withdrawn entries: what came from them goes
  for (const w of input.withdrawn) {
    if (w.to === 'superseded' || w.to === 'rule') continue;
    const s = follow(w.to);
    if (!live.has(s)) continue;
    if (deleted.has(s) || mergedFrom.has(s)) continue;
    // the owner put back, after taking the entry out, the text that came from that entry (by the provenance recorded
    // with the change): his later word keeps it. A merge, or text that came from other entries, does not count
    if (w.at && input.restored_changes.some((r) => r.topic === s && r.kind !== 'merged' && r.restored_at >= w.at! && restoredFrom(r, w))) continue;
    if (!a.changes.some((c) => c.source_ref === `withdrawn:${w.hash}`)) return fail('withdrawn_ignored', `${s}: не убрано то, что пришло из снятой записи «${w.text.slice(0, 80)}»`);
  }
  // ---- disputes and the owner's answers
  const answered = new Set(input.dispute_answers.map((d) => d.topic));
  const disputed = new Set<string>();
  for (const d of a.disputes) {
    if (!out.has(d.topic)) return fail('dispute', `${d.topic}: такой темы нет`);
    if (disputed.has(d.topic)) return fail('dispute', `${d.topic}: два спора`);
    if (norm(d.a.text) === norm(d.b.text)) return fail('dispute', `${d.topic}: версии одинаковые`);
    if (answered.has(d.topic)) return fail('dispute', `${d.topic}: владелец уже ответил, ответ надо применить`);
    disputed.add(d.topic);
  }
  for (const s of a.answers_applied) if (!answered.has(s)) return fail('answer_ignored', `${s}: ответа владельца по этой теме нет`);
  for (const s of answered) {
    if (!a.answers_applied.includes(s)) return fail('answer_ignored', s);
    if (out.has(s) && given.get(s)?.text === undefined) return fail('answer_ignored', `${s}: текст темы не дан`);
  }
  for (const s of a.answers_applied) { const t = out.get(s); if (t) out.set(s, { ...t, disputed: null, updatedAt: ctx.now }); }
  for (const d of a.disputes) { const t = out.get(d.topic)!; out.set(d.topic, { ...t, disputed: { question: d.question, a: d.a, b: d.b, asked_at: ctx.now, answer: null } }); }
  // ---- redirects: the old ones stay, merged slugs become new ones; a redirect to a merged slug points to its new place
  const result: MemoryTopic[] = [...out.values()];
  for (const [f, to] of mergedFrom) result.push({ ...live.get(f)!, text: '', redirectTo: to, disputed: null, pin: null, updatedAt: ctx.now });
  for (const t of ctx.current.filter((x) => x.redirectTo)) {
    let to = t.redirectTo!; for (let i = 0; i < 5 && mergedFrom.has(to); i++) to = mergedFrom.get(to)!;
    if (!deleted.has(to)) result.push({ ...t, redirectTo: to });
  }
  result.sort((x, y) => (x.slug < y.slug ? -1 : x.slug > y.slug ? 1 : 0));
  return {
    ok: true,
    result: {
      topics: result, consumed, rulesNew, changes, merges: a.merges, disputes: a.disputes, ruleConflicts: a.rule_conflicts,
      deleted: [...deleted], bodyChars: bodyChars(result), indexCount: result.filter((t) => !t.redirectTo && t.place === 'index').length,
    },
  };
}
