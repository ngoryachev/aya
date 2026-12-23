import { describe, expect, it } from 'vitest';
import { makeTeam } from './fakes.js';
import { StubSession, stubHand } from './hand-stub.js';
import { callTool, TOOLS } from '../src/tools.js';
import { createProject } from '../src/seed.js';
import { consoleApi } from '../src/console-api.js';
import type { Agent } from '../src/types.js';
import type { GuardCheckRow } from '../src/guard/hook.js';

/** Findings of the review: outside_read at the decision point, the console's labels and counts, a failed ask, close during a start. */

function setup(mode: 'table' | 'current', make?: () => StubSession) {
  const c = makeTeam(); c.runner.scripts = {};
  c.db.setSetting('guard', mode);
  const p = createProject(c.team, { name: 'Демо', goal: 'цель', executor: 'fake', start: false });
  const dev = c.team.agentsByRole(p.id, 'developer')[0]!;
  const h = stubHand(c.team, make);
  const tool = async (agent: Agent, name: string, args: Record<string, unknown>) => {
    const r = await callTool(TOOLS.find((t) => t.name === name)!, { team: c.team, agent }, args);
    let out: any = r.text; try { out = JSON.parse(r.text); } catch { /* text */ }
    return { ...r, out };
  };
  const rows = () => c.db.all<GuardCheckRow>('guard_checks', "source = 'hand' AND agent_id <> 'hand' ORDER BY at, rowid");
  const api = consoleApi(c.team, c.runtime);
  return { ...c, p, dev, ...h, tool, rows, api };
}
const READ = { request: 'тред про релиз', reason: 'узнать дату', tool: 'slack_read_thread', params: { channel_id: 'C0TEAMCHAN1', message_ts: '1796133144.738129' } };

describe('outside_read in table mode is decided at the decision point', () => {
  it('ext.read at level 1 for the role: the read waits for the owner although the read rule is off', async () => {
    const s = setup('table');
    s.team.guardTable.setLevel('ext.read', 'developer', 1);
    const r = await s.tool(s.dev, 'outside_read', READ);
    expect(r.out).toMatchObject({ status: 'pending_approval' });
    expect(s.session()?.work() ?? []).toHaveLength(0);   // the hand has not even started
    await s.team.gateway.approve(r.out.request_id);
    expect(s.session().work().map((c) => c.tool)).toEqual(['mcp__claude_ai_Slack__slack_read_thread']);
    expect(s.rows()).toEqual([expect.objectContaining({ class: 'ext.read', level: 1, decision: 'run', reviewedBy: 'owner', requestId: r.out.request_id })]);
  });

  it('levels 3 and 2 read at once and log what the decision point said', async () => {
    const s = setup('table');
    expect((await s.tool(s.dev, 'outside_read', READ)).isError).toBe(false);
    s.team.guardTable.setLevel('ext.read', 'developer', 2);
    expect((await s.tool(s.dev, 'outside_read', READ)).isError).toBe(false);
    expect(s.rows().map((r) => [r.level, r.decision, r.reviewedBy ?? null])).toEqual([[3, 'run', null], [2, 'run_review', null]]);
  });
});

describe('the console and a pending outside_call', () => {
  it('the inbox and the goal blocker name the connector, not a review channel', async () => {
    const s = setup('table');
    s.team.guardTable.setLevel('ext.send', 'developer', 1);
    const r = await s.tool(s.dev, 'outside_call', { server: 'Acme Notes', tool: 'notes_update', params: { id: 'n1' }, why: 'обновить' });
    expect(r.out.status).toBe('pending_approval');
    const w = s.api.inbox(s.p.id).waiting.find((x: any) => x.id === r.out.request_id) as any;
    expect(w.to).toBe('коннектор Acme Notes / notes_update');
  });

  it('class counts count a call once, by its run; refused calls and approved runs are not counted twice or listed for review', async () => {
    const s = setup('current');
    // developer: ext.send at level 2; in current every call waits for the owner first
    const r = await s.tool(s.dev, 'outside_call', { server: 'Acme Notes', tool: 'notes_update', params: { id: 'n1' }, why: 'обновить' });
    await s.team.gateway.approve(r.out.request_id);
    await s.tool(s.dev, 'outside_call', { server: 'Acme Notes', tool: 'notes_post_update', params: {}, why: 'объявить' });
    expect(s.rows().map((x) => x.outcome)).toEqual(['pending', 'ok', 'refused']);
    const g = s.api.guardChecks(s.p.id);
    expect(g.counts['ext.send']).toBe(1);
    expect(g.flags.review).toBe(0);
    expect(s.api.guardChecks(s.p.id, undefined, undefined, undefined, undefined, { review: true }).items).toHaveLength(0);
  });
});

describe('a failed ask of the owner', () => {
  it('still leaves a row, refused with the error', async () => {
    const s = setup('table');
    s.team.guardTable.setLevel('ext.send', 'developer', 1);
    s.team.ownerAsks.outside_call = { ask: async () => { throw new Error('шлюз недоступен'); } };
    const r = await s.tool(s.dev, 'outside_call', { server: 'Acme Notes', tool: 'notes_update', params: { id: 'n1' }, why: 'обновить' });
    expect(r.out.status).toBe('refused');
    expect(r.out.reason).toContain('шлюз недоступен');
    expect(s.rows().at(-1)).toMatchObject({ decision: 'ask_owner', outcome: 'refused' });
    expect(s.rows().at(-1)!.error).toContain('шлюз недоступен');
  });
});

describe('close() during a start', () => {
  it('is no failure of the hand: nothing is told to the owner', async () => {
    const c = makeTeam();
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    const { hand } = stubHand(c.team, () => {
      const s = new StubSession(); let first = true;
      s.status = async () => { if (first) { first = false; await gate; throw new Error('session closed'); } return structuredClone(s.servers); };
      return s;
    });
    const starting = hand.servers().catch((e: Error) => e);
    await new Promise((r) => setTimeout(r, 5));
    hand.close(); release();
    expect(String(await starting)).toContain('рука закрыта');
    expect(c.db.all('events', "type = 'agent.report'")).toHaveLength(0);
    expect(hand.state).toBe('idle');
  });
});
