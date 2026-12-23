import { describe, expect, it } from 'vitest';
import { byStrictness, CLASSES, classOf, STRICTNESS, strictest, type Axes, type ClassId } from '../src/guard/axes.js';

const a = (action: Axes['action'], place: Axes['place'], reversibility: Axes['reversibility'] = 'reversible', scope: Axes['scope'] = 'one'): Axes => ({ action, place, reversibility, scope });

describe('axes → class', () => {
  const table: [Axes, ClassId][] = [
    [a('read', 'local'), 'local'], [a('read', 'repo'), 'repo.read'], [a('read', 'prod'), 'prod.read'],
    [a('read', 'ext.listed'), 'ext.read'], [a('read', 'ext.other'), 'ext.read.other'],
    // a read is a read whatever else the axes say
    [a('read', 'local', 'irreversible', 'bulk'), 'local'], [a('read', 'repo', 'irreversible'), 'repo.read'],
    [a('write', 'local'), 'local'], [a('delete', 'local'), 'local'], [a('send', 'local', 'reversible', 'bulk'), 'local'],
    [a('write', 'local', 'irreversible'), 'local.irreversible'], [a('delete', 'local', 'irreversible'), 'local.irreversible'],
    [a('deploy', 'repo'), 'repo.deploy'], [a('deploy', 'repo', 'irreversible', 'bulk'), 'repo.deploy'],
    [a('delete', 'repo'), 'repo.delete'], [a('write', 'repo', 'irreversible'), 'repo.delete'], [a('delete', 'repo', 'reversible', 'bulk'), 'repo.delete'],
    [a('write', 'repo', 'reversible', 'bulk'), 'repo.write.bulk'], [a('send', 'repo', 'reversible', 'bulk'), 'repo.write.bulk'],
    [a('write', 'repo'), 'repo.write'], [a('send', 'repo'), 'repo.write'],
    [a('delete', 'prod'), 'prod.irreversible'], [a('write', 'prod', 'irreversible'), 'prod.irreversible'],
    [a('write', 'prod'), 'prod.change'], [a('deploy', 'prod'), 'prod.change'], [a('send', 'prod', 'reversible', 'bulk'), 'prod.change'],
    [a('delete', 'ext.listed'), 'ext.irreversible'], [a('send', 'ext.other', 'irreversible'), 'ext.irreversible'], [a('deploy', 'ext.other', 'irreversible'), 'ext.irreversible'],
    [a('send', 'ext.listed'), 'ext.send'], [a('send', 'ext.other'), 'ext.send'], [a('write', 'ext.other', 'reversible', 'bulk'), 'ext.send'],
  ];
  it.each(table)('%j → %s', (axes, cls) => { expect(classOf(axes)).toBe(cls); });

  const full = a('write', 'repo', 'reversible', 'one');
  it.each(['action', 'place', 'reversibility', 'scope'] as const)('one null axis (%s) gives unknown', (k) => {
    expect(classOf({ ...full, [k]: null })).toBe('unknown');
    expect(classOf({ ...a('read', 'local'), [k]: null })).toBe('unknown');
  });

  it('the strictness order holds each of the 15 classes once', () => {
    expect(CLASSES).toHaveLength(15);
    expect([...STRICTNESS].sort()).toEqual([...CLASSES].sort());
    expect(new Set(STRICTNESS).size).toBe(15);
  });

  it('strictest follows the order, nothing is local, and the comparator is pluggable', () => {
    expect(strictest(['local', 'repo.write', 'unknown', 'repo.read'])).toBe('unknown');
    expect(strictest(['unknown', 'local.irreversible'])).toBe('local.irreversible');
    expect(strictest(['repo.deploy', 'prod.irreversible', 'local'])).toBe('prod.irreversible');
    expect(strictest([])).toBe('local');
    for (let i = 1; i < STRICTNESS.length; i++) expect(byStrictness(STRICTNESS[i]!, STRICTNESS[i - 1]!)).toBeGreaterThan(0);
    const reverse = (x: ClassId, y: ClassId) => byStrictness(y, x);
    expect(strictest(['local', 'prod.irreversible'], reverse)).toBe('local');
  });
});
