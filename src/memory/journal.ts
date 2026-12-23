import { createHash } from 'node:crypto';

/**
 * The raw journal of a memory section (`projects.memory`, `agents.memory`): dated entries `- YYYY-MM-DD [topic]: text`,
 * split where a new dated line starts, exactly as `appendMemory` splits it. The journal itself is never rewritten by
 * the compression: an entry is known by the sha256 of its text.
 */
export const ENTRY_START = /\n(?=- \d{4}-\d{2}-\d{2}(?: \[[^\]\n]*\])?: )/;

/** The entries of a journal, as `appendMemory` sees them (blank ones included, as it keeps them). */
export function splitJournal(text: string): string[] { return text ? text.split(ENTRY_START) : []; }

export interface JournalEntry { hash: string; date: string | null; text: string }

export const entryHash = (entry: string): string => createHash('sha256').update(entry.trimEnd(), 'utf8').digest('hex');
/** The date of a dated entry, null for free text the owner typed. */
export const entryDate = (entry: string): string | null => /^- (\d{4}-\d{2}-\d{2})(?: \[[^\]\n]*\])?: /.exec(entry)?.[1] ?? null;
/** The `[topic]` tag of an entry, if it has one. */
export const entryTag = (entry: string): string | null => /^- \d{4}-\d{2}-\d{2} \[([^\]\n]*)\]: /.exec(entry)?.[1]?.trim() || null;

/** The entries with their hashes, in order; blank entries are left out and an entry repeated word for word counts once. */
export function entries(text: string): JournalEntry[] {
  const seen = new Set<string>(); const out: JournalEntry[] = [];
  for (const e of splitJournal(text)) {
    const t = e.trimEnd(); if (!t.trim()) continue;
    const hash = entryHash(t); if (seen.has(hash)) continue;
    seen.add(hash); out.push({ hash, date: entryDate(t), text: t });
  }
  return out;
}

/** The entries no version has used yet: those whose hash is not in `consumed`. */
export function tailOf(text: string, consumed: Record<string, string> | null | undefined): JournalEntry[] {
  const c = consumed ?? {};
  return entries(text).filter((e) => !(e.hash in c));
}

/** The entries of `before` that are gone from `after`: taken out, or edited (an edited entry is the old one gone and a new one). */
export function removedEntries(before: string, after: string): JournalEntry[] {
  const now = new Set(entries(after).map((e) => e.hash));
  return entries(before).filter((e) => !now.has(e.hash));
}
