import { describe, expect, it } from 'vitest';
import { makeTeam } from './fakes.js';
import { StubSession, stubHand } from './hand-stub.js';
import { classOfTool, HAND_CAPABILITY, HAND_REPORTED, HandOff, type HandLog } from '../src/hand.js';
import { createProject } from '../src/seed.js';
import type { GuardCheckRow } from '../src/guard/hook.js';

const log = (o: Partial<HandLog> = {}): HandLog => ({ agentId: 'a_dev', role: 'developer', projectId: 'p1', taskId: null, klass: 'ext.read', level: 3, decision: 'run', mode: 'table', why: 'проверка', ...o });
const rows = (c: ReturnType<typeof makeTeam>) => c.db.all<GuardCheckRow>('guard_checks', "source = 'hand' ORDER BY at, rowid");
const reports = (c: ReturnType<typeof makeTeam>) => c.db.all<{ summary: string; actorKind: string; payload: Record<string, unknown> }>('events', "type = 'agent.report' ORDER BY id");

describe('the class of a connector tool', () => {
  it('comes from its annotations: read-only is ext.read, a write ext.send, destructive ext.irreversible (and wins)', () => {
    expect(classOfTool({ readOnly: true })).toBe('ext.read');
    expect(classOfTool({ readOnly: false })).toBe('ext.send');
    expect(classOfTool({})).toBe('ext.send');
    expect(classOfTool(undefined)).toBe('ext.send');
    expect(classOfTool({ destructive: true })).toBe('ext.irreversible');
    expect(classOfTool({ readOnly: true, destructive: true })).toBe('ext.irreversible');
  });
});

describe('the connector hand', () => {
  it('starts on the first call, probes once, calls with exactly the parameters and logs masked rows', async () => {
    const c = makeTeam(); c.runner.scripts = {};
    c.team.secrets = { names: () => ['NOTES_KEY'], get: (n: string) => (n === 'NOTES_KEY' ? 'nk-секретный-ключ' : undefined) } as never;
    const { hand, sessions, session } = stubHand(c.team);
    expect(hand.state).toBe('idle');
    const r = await hand.call('Acme Notes', 'notes_search', { q: 'отчёт nk-секретный-ключ', token: 'ghp_abcdef123456' }, log());
    expect(hand.state).toBe('ready');
    expect(sessions).toHaveLength(1);
    expect(session().calls.map((x) => x.tool)).toEqual(['mcp__claude_ai_Slack__slack_read_user_profile', 'mcp__Acme_Notes__notes_search']);
    expect(session().calls[1]!.args).toEqual({ q: 'отчёт nk-секретный-ключ', token: 'ghp_abcdef123456' });
    expect(r).toMatchObject({ isError: false, output: 'ответ mcp__Acme_Notes__notes_search' });
    const [probe, call] = rows(c);
    expect(probe).toMatchObject({ source: 'hand', agentId: 'hand', role: 'hand', projectId: '', server: 'claude.ai Slack', tool: 'slack_read_user_profile', class: 'ext.read', outcome: 'ok', parserVersion: 'hand-1' });
    expect(call).toMatchObject({ source: 'hand', agentId: 'a_dev', server: 'Acme Notes', tool: 'notes_search', class: 'ext.read', level: 3, decision: 'run', mode: 'table', outcome: 'ok', checkId: null, parts: [] });
    expect(call!.command).toBe('Acme Notes/notes_search {"q":"отчёт ***","token":"***"}');
    expect(JSON.stringify(rows(c))).not.toContain('nk-секретный-ключ');
    // a second call uses the same session, no second probe
    await hand.call('Acme Notes', 'notes_search', { q: 'ещё' }, log());
    expect(sessions).toHaveLength(1);
    expect(session().calls.filter((x) => x.tool.endsWith('slack_read_user_profile'))).toHaveLength(1);
  });

  it('concurrent first calls share one start', async () => {
    const c = makeTeam(); const { hand, sessions } = stubHand(c.team);
    await Promise.all([hand.call('Acme Notes', 'notes_search', { q: '1' }, log()), hand.call('Acme Notes', 'notes_search', { q: '2' }, log()), hand.servers()]);
    expect(sessions).toHaveLength(1);
  });

  it('a tool that answers with an error is a result with isError, and its row says error', async () => {
    const c = makeTeam();
    const { hand } = stubHand(c.team, () => { const s = new StubSession(); s.answers.notes_update = () => ({ content: [{ type: 'text', text: 'нет такой заметки' }], isError: true }); return s; });
    const r = await hand.call('Acme Notes', 'notes_update', { id: 'n0' }, log({ klass: 'ext.send', level: 2, decision: 'run_review' }));
    expect(r.isError).toBe(true);
    expect(rows(c).at(-1)).toMatchObject({ outcome: 'error', error: 'нет такой заметки', decision: 'run_review', level: 2 });
  });

  it('without the capability it is disabled for good, the owner is told once, and calls are hand_off', async () => {
    const c = makeTeam();
    const { hand, sessions } = stubHand(c.team, () => { const s = new StubSession(); s.caps = ['something_else_v1']; return s; });
    await expect(hand.call('Acme Notes', 'notes_search', { q: 'x' }, log())).rejects.toBeInstanceOf(HandOff);
    expect(hand.state).toBe('disabled');
    expect(hand.offReason()).toContain(HAND_CAPABILITY);
    expect(sessions[0]!.closes).toBe(1);
    expect(sessions[0]!.calls).toHaveLength(0);   // no probe without the capability
    const r1 = reports(c);
    expect(r1).toHaveLength(1);
    expect(r1[0]).toMatchObject({ actorKind: 'system', payload: { system: 'capability' } });
    expect(r1[0]!.summary).toContain(HAND_CAPABILITY);
    // a second call: not started again, not told again; the row says hand_off
    await expect(hand.call('Acme Notes', 'notes_search', { q: 'y' }, log())).rejects.toThrow(/рука выключена/);
    expect(sessions).toHaveLength(1);
    expect(reports(c)).toHaveLength(1);
    expect(rows(c).at(-1)).toMatchObject({ outcome: 'hand_off', tool: 'notes_search' });
    expect(rows(c).at(-1)!.error).toContain(HAND_CAPABILITY);
  });

  it('a failed probe takes it down with one report; after the backoff it starts again and recovers', async () => {
    const c = makeTeam();
    let t = Date.parse('2026-12-23T10:00:00Z'); let failing = true;
    const { hand, sessions } = stubHand(c.team, () => { const s = new StubSession(); if (failing) s.probeFails = 'connector timeout'; return s; }, { now: () => t });
    await expect(hand.call('Acme Notes', 'notes_search', { q: 'x' }, log())).rejects.toThrow(/проба чтения не прошла: connector timeout/);
    expect(hand.state).toBe('down');
    expect(rows(c).find((r) => r.tool === 'slack_read_user_profile')).toMatchObject({ outcome: 'error', error: 'connector timeout' });
    expect(reports(c)).toHaveLength(1);
    expect(c.db.setting(HAND_REPORTED)).toBe('probe');
    // within the backoff: refused at once, no new session
    t += 30_000;
    await expect(hand.call('Acme Notes', 'notes_search', { q: 'x' }, log())).rejects.toBeInstanceOf(HandOff);
    expect(sessions).toHaveLength(1);
    // after a minute it tries again: the probe fails again, still one report; the next pause is longer
    t += 31_000;
    await expect(hand.servers()).rejects.toBeInstanceOf(HandOff);
    expect(sessions).toHaveLength(2);
    expect(reports(c)).toHaveLength(1);
    expect(hand.retryAt - t).toBe(5 * 60_000);
    // the connector is back: the hand is ready, the episode is over
    failing = false; t += 5 * 60_000 + 1;
    const r = await hand.call('Acme Notes', 'notes_search', { q: 'x' }, log());
    expect(r.isError).toBe(false);
    expect(hand.state).toBe('ready');
    expect(c.db.setting(HAND_REPORTED)).toBe('');
  });

  it('a call the session cannot make takes the hand down until the backoff', async () => {
    const c = makeTeam(); let t = 1_000_000;
    const { hand } = stubHand(c.team, () => { const s = new StubSession(); s.answers.notes_search = () => { throw new Error('MCP server not connected'); }; return s; }, { now: () => t });
    await expect(hand.call('Acme Notes', 'notes_search', { q: 'x' }, log())).rejects.toThrow(/MCP server not connected/);
    expect(hand.state).toBe('down');
    expect(rows(c).at(-1)).toMatchObject({ outcome: 'error', error: 'MCP server not connected' });
    expect(hand.offReason()).toMatch(/перезапускается/);
    t += 61_000;
    expect(hand.offReason()).toBeNull();
  });

  it('waits until no connector is pending', async () => {
    const c = makeTeam(); let polls = 0;
    const { hand } = stubHand(c.team, () => {
      const s = new StubSession(); const all = s.servers;
      s.status = async () => { polls++; return polls < 3 ? all.map((x) => ({ ...x, status: 'pending' })) : structuredClone(all); };
      return s;
    });
    expect((await hand.servers()).map((s) => s.status)).toEqual(['connected', 'connected']);
    expect(polls).toBeGreaterThanOrEqual(3);
  });

  it('close() ends the session; the next call starts a new one', async () => {
    const c = makeTeam(); const { hand, sessions } = stubHand(c.team);
    await hand.servers();
    hand.close();
    expect(sessions[0]!.closes).toBe(1);
    expect(hand.state).toBe('idle');
    await hand.servers();
    expect(sessions).toHaveLength(2);
  });

  it('a project console does not list the probe row', async () => {
    const c = makeTeam(); const p = createProject(c.team, { name: 'Демо', goal: 'цель', executor: 'fake', start: false });
    const { hand } = stubHand(c.team); await hand.servers();
    expect(rows(c)).toHaveLength(1);
    expect(c.db.all('guard_checks', 'project_id = ?', p.id)).toHaveLength(0);
  });
});
