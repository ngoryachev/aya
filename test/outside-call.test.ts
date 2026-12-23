import { describe, expect, it } from 'vitest';
import { makeTeam } from './fakes.js';
import { StubSession, stubHand } from './hand-stub.js';
import { callTool, TOOLS, toolsFor } from '../src/tools.js';
import { createProject } from '../src/seed.js';
import { consoleApi } from '../src/console-api.js';
import type { Agent, Message } from '../src/types.js';
import type { GuardCheckRow } from '../src/guard/hook.js';
import type { Grant } from '../src/guard/decide.js';

function setup(mode: 'table' | 'current', make?: () => StubSession) {
  const c = makeTeam(); c.runner.scripts = {};
  c.db.setSetting('guard', mode);
  const p = createProject(c.team, { name: 'Демо', goal: 'цель', executor: 'fake', start: false });
  const dev = c.team.agentsByRole(p.id, 'developer')[0]!; const pm = c.team.pm(p.id)!;
  const h = stubHand(c.team, make);
  const call = async (agent: Agent, args: Record<string, unknown>) => {
    const r = await callTool(TOOLS.find((t) => t.name === 'outside_call')!, { team: c.team, agent }, args);
    expect(r.isError).toBe(false);
    return JSON.parse(r.text) as Record<string, any>;
  };
  const rows = () => c.db.all<GuardCheckRow>('guard_checks', "source = 'hand' AND agent_id <> 'hand' ORDER BY at, rowid");
  const wakes = (agentId: string) => c.db.all<{ reason: string; payload: Record<string, string> }>('wakeups', 'agent_id = ? ORDER BY created_at', agentId);
  return { ...c, p, dev, pm, ...h, call, rows, wakes };
}

describe('outside_call in table mode', () => {
  it('level 3 (a read for a developer) runs at once, as outside data, sampled through the table', async () => {
    const s = setup('table');
    (s.team as unknown as { random: () => number }).random = () => 0;   // every level-3 row would be in the sample
    const r = await s.call(s.dev, { server: 'Acme Notes', tool: 'notes_search', params: { q: 'релиз' }, why: 'найти заметку о релизе' });
    expect(r.status).toBe('executed');
    expect(r.check).toBeUndefined();
    expect(r.result).toContain('<внешние_данные источник="Acme Notes/notes_search">');
    expect(r.result).toContain('ответ mcp__Acme_Notes__notes_search');
    expect(s.session().work()).toEqual([{ tool: 'mcp__Acme_Notes__notes_search', args: { q: 'релиз' } }]);
    expect(s.rows()).toEqual([expect.objectContaining({ class: 'ext.read', level: 3, decision: 'run', outcome: 'ok', sample: true, projectId: s.p.id, agentId: s.dev.id, role: 'developer', mode: 'table' })]);
  });

  it('level 2 (a write for a developer) runs and is marked "проверь"; the console lists it for review', async () => {
    const s = setup('table');
    const r = await s.call(s.dev, { server: 'Acme Notes', tool: 'notes_update', params: { id: 'n1', text: 'готово' }, why: 'отметить заметку' });
    expect(r).toMatchObject({ status: 'executed', check: true });
    expect(r.note).toContain('проверь');
    expect(s.rows()).toEqual([expect.objectContaining({ class: 'ext.send', level: 2, decision: 'run_review', outcome: 'ok', sample: false })]);
    const g = consoleApi(s.team, s.runtime).guardChecks(s.p.id, undefined, undefined, undefined, undefined, { review: true });
    expect(g.items).toHaveLength(1);
    expect(g.items[0]).toMatchObject({ server: 'Acme Notes', tool: 'notes_update', outcome: 'ok', level: 2, source: 'hand' });
    expect(g.flags.review).toBe(1);
    expect(g.counts['ext.send']).toBe(1);
  });

  it('level 1 asks the owner; on approval the hand makes exactly that call and the agent is woken with the result', async () => {
    const s = setup('table');
    const r = await s.call(s.pm, { server: 'Acme Notes', tool: 'notes_update', params: { id: 'n2', text: 'новый текст' }, why: 'обновить статус' });
    expect(r.status).toBe('pending_approval');
    expect(r.next).toContain('Заверши ход');
    expect(s.session().work()).toHaveLength(0);
    const m = s.team.gateway.message(r.request_id);
    expect(m).toMatchObject({ kind: 'outside_call', status: 'pending_approval', agentId: s.pm.id });
    expect(s.rows()).toEqual([expect.objectContaining({ decision: 'ask_owner', outcome: 'pending', level: 1, requestId: m.id })]);
    expect(m.action).toMatchObject({ type: 'outside_call', server: 'Acme Notes', tool: 'notes_update', guardRowId: s.rows()[0]!.id });
    expect(s.db.all('events', "type = 'gateway.approval_needed'").length).toBe(1);

    const sent = await s.team.gateway.approve(m.id);
    expect(sent.status).toBe('sent');
    expect(s.session().work()).toEqual([{ tool: 'mcp__Acme_Notes__notes_update', args: { id: 'n2', text: 'новый текст' } }]);
    const run = s.rows().at(-1)!;
    expect(run).toMatchObject({ decision: 'run', outcome: 'ok', requestId: m.id, reviewedBy: 'owner' });
    const wake = s.wakes(s.pm.id).find((w) => w.reason === 'outside_result')!;
    expect(wake.payload.requestId).toBe(m.id);
    expect(s.team.gateway.readText(wake.payload.messageId!)).toContain('ответ mcp__Acme_Notes__notes_update');
    // the result wakes the agent once: not also as a sent message
    expect(s.wakes(s.pm.id).some((w) => w.reason === 'message_sent')).toBe(false);
  });

  it('a rejection wakes the agent with message_rejected, and the hand makes no call', async () => {
    const s = setup('table');
    const r = await s.call(s.pm, { server: 'Acme Notes', tool: 'notes_update', params: { id: 'n3' }, why: 'обновить' });
    s.team.gateway.reject(r.request_id, 'не сейчас');
    expect(s.wakes(s.pm.id).find((w) => w.reason === 'message_rejected')!.payload.messageId).toBe(r.request_id);
    expect(s.session().work()).toHaveLength(0);
  });

  it('a destructive tool is always level 1, even for a role the table lets write', async () => {
    const s = setup('table');
    const r = await s.call(s.dev, { server: 'Acme Notes', tool: 'notes_purge', params: { all: true }, why: 'почистить' });
    expect(r.status).toBe('pending_approval');
    expect(s.rows()[0]).toMatchObject({ class: 'ext.irreversible', level: 1 });
    const r2 = await s.call(s.dev, { server: 'Acme Notes', tool: 'notes_archive', params: {}, why: 'архив' });
    expect(r2.status).toBe('pending_approval');
  });

  it('a grant part 4 would issue stands in for the ask at level 1, spent on its own row; never at level 2; an irreversible call needs a one-time grant with its hash', async () => {
    const s = setup('table');
    const spent: string[] = [];
    s.team.guardGrants = {
      find: (ctx) => ({ kind: 'task', id: 'g_task', klass: ctx.klass, agentId: ctx.agentId, taskId: ctx.taskId }) satisfies Grant,
      consume: (g, checkId) => { spent.push(`${g.id}:${checkId}`); return true; },
    };
    const t = s.team.createTask({ projectId: s.p.id, title: 'задача' }, { kind: 'owner' });
    // pm / ext.send is level 1: the grant lets it run
    expect((await s.call(s.pm, { server: 'Acme Notes', tool: 'notes_update', params: { id: 'n1' }, why: 'по задаче', task_id: t.id })).status).toBe('executed');
    const pass = s.rows().find((r) => r.decision === 'passed_task'); const run = s.rows().find((r) => r.decision === 'run');
    expect(pass).toMatchObject({ decision: 'passed_task', outcome: 'pending', requestId: 'g_task', level: 1 });
    expect(run).toMatchObject({ decision: 'run', outcome: 'ok', requestId: 'g_task', level: 1 });
    expect(spent).toEqual([`g_task:${pass!.id}`]);
    // developer / ext.send is level 2: still run for review, the grant is not spent
    expect(await s.call(s.dev, { server: 'Acme Notes', tool: 'notes_update', params: { id: 'n2' }, why: 'по задаче', task_id: t.id })).toMatchObject({ status: 'executed', check: true });
    expect(spent).toHaveLength(1);
    expect(s.rows().filter((r) => r.agentId === s.dev.id)).toEqual([expect.objectContaining({ decision: 'run_review', level: 2 })]);
    // irreversible: a task grant does not cover it
    expect((await s.call(s.pm, { server: 'Acme Notes', tool: 'notes_purge', params: {}, why: 'по задаче', task_id: t.id })).status).toBe('pending_approval');
    expect(spent).toHaveLength(1);
  });

  it('a grant that cannot be spent any more (consume false) leaves the call with the owner', async () => {
    const s = setup('table');
    s.team.guardGrants = { find: (ctx) => ({ kind: 'once', id: 'g_once', klass: ctx.klass, agentId: ctx.agentId, hash: ctx.hash }), consume: () => false };
    const r = await s.call(s.pm, { server: 'Acme Notes', tool: 'notes_update', params: { id: 'n1' }, why: 'обновить' });
    expect(r.status).toBe('pending_approval');
    expect(s.session().work()).toHaveLength(0);
    expect(s.rows()).toEqual([expect.objectContaining({ decision: 'ask_owner', outcome: 'pending', level: 1 })]);
    expect(s.rows()[0]!.why).toContain('g_once');
  });

  it('people-facing tools are refused: the fixed list, and a write whose name says it reaches people', async () => {
    const s = setup('table');
    const a = await s.call(s.dev, { server: 'claude.ai Slack', tool: 'slack_send_message', params: { channel_id: 'C0TEST0001', message: 'привет' }, why: 'написать' });
    expect(a.status).toBe('refused');
    expect(a.reason).toMatch(/message_send.*thread_reply.*slack_react/);
    const b = await s.call(s.dev, { server: 'Acme Notes', tool: 'notes_post_update', params: { text: 'всем привет' }, why: 'объявить' });
    expect(b.status).toBe('refused');
    expect(b.reason).toContain('message_send');
    // a read-only tool with such a word is a read
    expect((await s.call(s.dev, { server: 'Acme Notes', tool: 'notes_list_comments', params: {}, why: 'прочитать' })).status).toBe('executed');
    expect(s.session().work().map((c) => c.tool)).toEqual(['mcp__Acme_Notes__notes_list_comments']);
    expect(s.rows().filter((r) => r.outcome === 'refused')).toHaveLength(2);
  });

  it('an unknown server or tool is refused with what there is', async () => {
    const s = setup('table');
    const a = await s.call(s.dev, { server: 'Nope', tool: 'x', params: {}, why: 'проверка' });
    expect(a.status).toBe('refused');
    expect(a.reason).toContain('Acme Notes');
    const b = await s.call(s.dev, { server: 'Acme Notes', tool: 'notes_nope', params: {}, why: 'проверка' });
    expect(b.status).toBe('refused');
    expect(b.reason).toContain('notes_search (ext.read)');
    expect(b.reason).toContain('notes_purge (ext.irreversible)');
    expect(b.reason).toContain('notes_post_update (пишет людям: нельзя)');
  });

  it('accepts the full mcp__ name of a tool', async () => {
    const s = setup('table');
    expect((await s.call(s.dev, { server: 'Acme Notes', tool: 'mcp__Acme_Notes__notes_search', params: {}, why: 'проверка' })).status).toBe('executed');
  });

  it('reports the hand as off when it is disabled or not assembled, with no fallback', async () => {
    const s = setup('table', () => { const x = new StubSession(); x.caps = []; return x; });
    const r = await s.call(s.dev, { server: 'Acme Notes', tool: 'notes_search', params: {}, why: 'проверка' });
    expect(r.status).toBe('hand_off');
    expect(r.reason).toContain('mcp_call_result_not_for_model_v1');
    expect(r.reason).toContain('владельцу');
    expect(s.db.all('events', "type = 'agent.report'")).toHaveLength(1);
    s.team.hand = null;
    const r2 = await s.call(s.dev, { server: 'Acme Notes', tool: 'notes_search', params: {}, why: 'проверка' });
    expect(r2).toMatchObject({ status: 'hand_off' });
    expect(r2.reason).toContain('рука не подключена');
    expect(s.rows().every((x) => x.outcome === 'hand_off')).toBe(true);
  });

  it('every role has the tool', () => {
    for (const role of ['pm', 'techlead', 'developer', 'architect', 'tester']) expect(toolsFor(role, []).some((t) => t.name === 'outside_call')).toBe(true);
  });
});

describe('outside_call in current mode', () => {
  it('every call waits for the owner, even a read; the row has the table level and the mode', async () => {
    const s = setup('current');
    const r = await s.call(s.dev, { server: 'Acme Notes', tool: 'notes_search', params: { q: 'x' }, why: 'прочитать' });
    expect(r.status).toBe('pending_approval');
    expect(s.rows()).toEqual([expect.objectContaining({ class: 'ext.read', level: 3, decision: 'ask_owner', outcome: 'pending', mode: 'current', sample: false })]);
    // a grant is not looked at in current
    s.team.guardGrants = { find: (ctx) => ({ kind: 'task', id: 'g', klass: ctx.klass, agentId: ctx.agentId, taskId: ctx.taskId }), consume: () => true };
    expect((await s.call(s.dev, { server: 'Acme Notes', tool: 'notes_update', params: {}, why: 'запись' })).status).toBe('pending_approval');
    await s.team.gateway.approve(r.request_id);
    expect(s.session().work()).toEqual([{ tool: 'mcp__Acme_Notes__notes_search', args: { q: 'x' } }]);
    expect(s.wakes(s.dev.id).some((w) => w.reason === 'outside_result')).toBe(true);
    // a pending row is nothing to review, even at level 2
    expect(consoleApi(s.team, s.runtime).guardChecks(s.p.id, undefined, undefined, undefined, undefined, { review: true }).items).toHaveLength(0);
  });

  it('people-facing tools are refused in current too', async () => {
    const s = setup('current');
    expect((await s.call(s.dev, { server: 'claude.ai Slack', tool: 'slack_add_reaction', params: {}, why: 'реакция' })).status).toBe('refused');
  });

  it('an approval with the hand off keeps the call waiting and says why', async () => {
    const s = setup('current');
    const r = await s.call(s.dev, { server: 'Acme Notes', tool: 'notes_search', params: {}, why: 'прочитать' });
    s.team.hand = null;
    await expect(s.team.gateway.approve(r.request_id)).rejects.toThrow(/рука не подключена/);
    expect(s.team.gateway.message(r.request_id).status).toBe('pending_approval');
    expect(s.db.all<{ summary: string }>('events', "type = 'gateway.error'").at(-1)!.summary).toContain('рука не подключена');
    const m: Message = s.team.gateway.message(r.request_id);
    expect(m.kind).toBe('outside_call');
  });
});
