/**
 * The axes of one part of a shell command and the class they give. The class is a fixed, pure function of the axes:
 * the classifier only finds the axes, and what they mean is decided here, once.
 */

export type Action = 'read' | 'write' | 'delete' | 'send' | 'deploy';
/**
 * Where the part acts. `local`: the working copy and this machine; `repo`: a git remote by name, and `gh`; `prod`: a
 * host the project marks as production; `ext.listed`: a listed outside host (`LISTED_HOSTS`) or one the project marks
 * as its own; `ext.other`: any other outside host.
 */
export type Place = 'local' | 'repo' | 'prod' | 'ext.listed' | 'ext.other';
export type Reversibility = 'reversible' | 'irreversible';
export type Scope = 'one' | 'bulk';

/** An axis the classifier could not determine is null: the part's class is then `unknown`. */
export interface Axes { action: Action | null; place: Place | null; reversibility: Reversibility | null; scope: Scope | null }

export const CLASSES = [
  'local', 'local.irreversible',
  'repo.read', 'repo.write', 'repo.write.bulk', 'repo.delete', 'repo.deploy',
  'prod.read', 'prod.change', 'prod.irreversible',
  'ext.read', 'ext.read.other', 'ext.send', 'ext.irreversible',
  'unknown',
] as const;
export type ClassId = (typeof CLASSES)[number];

/** Bumped whenever `classOf` or `STRICTNESS` change meaning: a logged row says which version classified it. */
export const CLASSES_VERSION = 1;

/**
 * The fallback order of the classes, least strict first. A compound command gets the strictest class among its parts.
 * Later parts of the work compare by level first and use this order only to break ties: the comparator is a parameter.
 */
export const STRICTNESS = [
  'local', 'repo.read', 'ext.read', 'prod.read', 'repo.write', 'ext.read.other', 'ext.send',
  'prod.change', 'repo.write.bulk', 'unknown', 'local.irreversible', 'repo.delete', 'ext.irreversible',
  'repo.deploy', 'prod.irreversible',
] as const satisfies readonly ClassId[];

export type CompareClasses = (a: ClassId, b: ClassId) => number;
export const byStrictness: CompareClasses = (a, b) => STRICTNESS.indexOf(a) - STRICTNESS.indexOf(b);

/** The strictest of the classes by `compare`; nothing at all is `local`. */
export function strictest(classes: readonly ClassId[], compare: CompareClasses = byStrictness): ClassId {
  let best: ClassId | null = null;
  for (const c of classes) if (best === null || compare(c, best) > 0) best = c;
  return best ?? 'local';
}

/**
 * Classes whose effect cannot be undone. When the service model gives one of them, the "for this task" and "always
 * allow" answers are not offered (part 4). Derived from the class wherever it is needed: never stored as a flag.
 */
export const IRREVERSIBLE_CLASSES = ['local.irreversible', 'repo.delete', 'repo.deploy', 'prod.irreversible', 'ext.irreversible'] as const satisfies readonly ClassId[];
export const isIrreversible = (c: ClassId | null | undefined): boolean => c != null && (IRREVERSIBLE_CLASSES as readonly ClassId[]).includes(c);

/** The class of a part's axes. Total and pure: evaluated top to bottom. */
export function classOf(a: Axes): ClassId {
  const { action, place, reversibility, scope } = a;
  if (action === null || place === null || reversibility === null || scope === null) return 'unknown';
  if (action === 'read') {
    return place === 'local' ? 'local' : place === 'repo' ? 'repo.read' : place === 'prod' ? 'prod.read' : place === 'ext.listed' ? 'ext.read' : 'ext.read.other';
  }
  const gone = action === 'delete' || reversibility === 'irreversible';
  switch (place) {
    case 'local': return reversibility === 'irreversible' ? 'local.irreversible' : 'local';
    case 'repo':
      if (action === 'deploy') return 'repo.deploy';
      if (gone) return 'repo.delete';
      return scope === 'bulk' ? 'repo.write.bulk' : 'repo.write';
    case 'prod': return gone ? 'prod.irreversible' : 'prod.change';
    case 'ext.listed': case 'ext.other': return gone ? 'ext.irreversible' : 'ext.send';
  }
}
