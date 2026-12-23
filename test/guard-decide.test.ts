import { describe, expect, it } from 'vitest';
import { callHash, decide, noGrants, type DecideCtx, type Grant, type GrantLookup, type GuardCall } from '../src/guard/decide.js';
import type { ClassId } from '../src/guard/axes.js';
import type { Level } from '../src/guard/table.js';

const call: GuardCall = { kind: 'outside_call', server: 'Acme Notes', tool: 'notes_update', params: { id: 'n1', text: 'привет' } };
const ctx = (o: Partial<DecideCtx> = {}): DecideCtx => ({ agentId: 'a_dev', role: 'developer', projectId: 'p1', taskId: 't1', mode: 'table', klass: 'ext.send', call, hash: 'h1', ...o });
/** A table that gives every class the same level, the hard limits aside. */
const table = (level: Level) => ({ decide: (k: ClassId) => (k === 'ext.irreversible' ? 1 : level) as Level });
const grants = (g: Grant | null): GrantLookup => ({ find: () => g, consume: () => true });

describe('the guard decision point', () => {
  it('table mode: level 3 runs, 2 runs for review, 1 asks the owner', () => {
    expect(decide(ctx(), { table: table(3) })).toMatchObject({ action: 'run', level: 3 });
    expect(decide(ctx(), { table: table(2) })).toMatchObject({ action: 'run_review', level: 2 });
    expect(decide(ctx(), { table: table(1) })).toMatchObject({ action: 'ask_owner', level: 1 });
  });

  it('an irreversible class always asks the owner, whatever the table holds', () => {
    expect(decide(ctx({ klass: 'ext.irreversible' }), { table: table(3) })).toMatchObject({ action: 'ask_owner', level: 1 });
  });

  it('current mode asks the owner for every outside call, and still gives the level for the log', () => {
    expect(decide(ctx({ mode: 'current' }), { table: table(3) })).toMatchObject({ action: 'ask_owner', level: 3 });
    expect(decide(ctx({ mode: 'current', klass: 'ext.read' }), { table: table(3) }).action).toBe('ask_owner');
  });

  it('texts to people go to the owner in both modes, never through a grant', () => {
    const people: GuardCall = { kind: 'people', messageId: 'm_1' };
    const g: Grant = { kind: 'task', id: 'g1', klass: 'ext.send', agentId: 'a_dev', taskId: 't1' };
    for (const mode of ['table', 'current'] as const) expect(decide(ctx({ mode, call: people }), { table: table(3), grants: grants(g) })).toMatchObject({ action: 'ask_owner', level: 1 });
  });

  it('a people-facing connector tool is refused: on the list, or by a word in its name unless it is read-only', () => {
    expect(decide(ctx({ call: { kind: 'outside_call', server: 'claude.ai Slack', tool: 'slack_send_message', params: {} } }), { table: table(3) }).action).toBe('refuse');
    expect(decide(ctx({ call: { kind: 'outside_call', server: 'Acme Notes', tool: 'notes_post_update', params: {} } }), { table: table(3) }).action).toBe('refuse');
    expect(decide(ctx({ call: { kind: 'outside_call', server: 'Acme Notes', tool: 'Notify_Team', params: {} } }), { table: table(3) }).action).toBe('refuse');
    // read-only says it reaches nobody: the word alone does not refuse it
    expect(decide(ctx({ klass: 'ext.read', call: { kind: 'outside_call', server: 'Acme Notes', tool: 'notes_list_comments', params: {}, readOnly: true } }), { table: table(3) }).action).toBe('run');
  });

  it('the grants step comes after the level and only where the level asks the owner; noGrants falls through', () => {
    const g: Grant = { kind: 'task', id: 'g1', klass: 'ext.send', agentId: 'a_dev', taskId: 't1' };
    expect(decide(ctx(), { table: table(1), grants: grants(g) })).toMatchObject({ action: 'run', grant: g, level: 1 });
    expect(decide(ctx(), { table: table(1), grants: noGrants }).action).toBe('ask_owner');
    expect(noGrants.consume(g, 'gc_1')).toBe(false);
    // at levels 3 and 2 a grant takes no part: it is not even looked up, so a one-time grant is not wasted
    let looked = 0;
    const counting: GrantLookup = { find: () => { looked++; return g; }, consume: () => true };
    const at2 = decide(ctx(), { table: table(2), grants: counting });
    expect(at2).toMatchObject({ action: 'run_review', level: 2 });
    expect(at2.grant).toBeUndefined();
    const at3 = decide(ctx(), { table: table(3), grants: counting });
    expect(at3).toMatchObject({ action: 'run', level: 3 });
    expect(at3.grant).toBeUndefined();
    expect(looked).toBe(0);
    expect(decide(ctx(), { table: table(1) }).action).toBe('ask_owner');
    // a grant of another task, agent or class covers nothing
    expect(decide(ctx(), { table: table(1), grants: grants({ ...g, taskId: 't2' }) }).action).toBe('ask_owner');
    expect(decide(ctx(), { table: table(1), grants: grants({ ...g, agentId: 'a_other' }) }).action).toBe('ask_owner');
    expect(decide(ctx(), { table: table(1), grants: grants({ ...g, klass: 'ext.read' }) }).action).toBe('ask_owner');
  });

  it('in current mode a grant does not let a call run', () => {
    const g: Grant = { kind: 'task', id: 'g1', klass: 'ext.send', agentId: 'a_dev', taskId: 't1' };
    expect(decide(ctx({ mode: 'current' }), { table: table(3), grants: grants(g) }).action).toBe('ask_owner');
  });

  it('an irreversible class: a task grant never covers it, a one-time grant only with the same hash', () => {
    const k = ctx({ klass: 'ext.irreversible', hash: 'h_exact' });
    expect(decide(k, { table: table(3), grants: grants({ kind: 'task', id: 'g1', klass: 'ext.irreversible', agentId: 'a_dev', taskId: 't1' }) }).action).toBe('ask_owner');
    expect(decide(k, { table: table(3), grants: grants({ kind: 'once', id: 'g2', klass: 'ext.irreversible', agentId: 'a_dev', hash: 'h_other' }) }).action).toBe('ask_owner');
    expect(decide(k, { table: table(3), grants: grants({ kind: 'once', id: 'g3', klass: 'ext.irreversible', agentId: 'a_dev', hash: 'h_exact' }) })).toMatchObject({ action: 'run', grant: { id: 'g3' } });
  });

  it('a table that cannot be read gives level 1, never a laxer one', () => {
    expect(decide(ctx(), { table: { decide: () => { throw new Error('нет базы'); } } })).toMatchObject({ action: 'ask_owner', level: 1 });
  });

  it('callHash is stable under key order and masks secrets', () => {
    const a = callHash({ kind: 'outside_call', server: 'Acme Notes', tool: 'notes_update', params: { b: 1, a: { y: 'x', z: 'секрет-12345' } } }, ['секрет-12345']);
    const b = callHash({ kind: 'outside_call', server: 'Acme Notes', tool: 'notes_update', params: { a: { z: 'секрет-12345', y: 'x' }, b: 1 } }, ['секрет-12345']);
    expect(a).toBe(b);
    // the secret itself does not change the hash: it is masked first
    const c = callHash({ kind: 'outside_call', server: 'Acme Notes', tool: 'notes_update', params: { a: { z: 'другой-99999', y: 'x' }, b: 1 } }, ['другой-99999']);
    expect(c).toBe(a);
    expect(callHash({ kind: 'outside_call', server: 'Acme Notes', tool: 'notes_update', params: { b: 2 } }, [])).not.toBe(a);
    expect(callHash({ kind: 'shell', command: 'curl -H "Authorization: Bearer abc" x' }, [])).toBe(callHash({ kind: 'shell', command: 'curl -H "Authorization: Bearer zzz" x' }, []));
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
});
