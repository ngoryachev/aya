import { describe, expect, it } from 'vitest';
import { makeTeam } from './fakes.js';
import { StubSession, stubHand } from './hand-stub.js';
import { callTool, TOOLS } from '../src/tools.js';
import { createPersona, createProject } from '../src/seed.js';
import { consoleApi } from '../src/console-api.js';
import type { Agent } from '../src/types.js';
import type { GuardCheckRow } from '../src/guard/hook.js';
import { isPeopleFacing } from '../src/guard/people.js';
import { classOfTool } from '../src/hand.js';

/** Edge cases of the connector hand, found in the test phase. Invented data only, stub session, no SDK or Slack. */

class FakeSlack {
  name = 'slack';
  sent: { to: string; text: string }[] = [];
  async send(msg: { to: string; text: string; threadId: string | null }) { this.sent.push(msg); return { externalId: '1796133200.000100', threadId: `D0IVAN0001:1796133200.000100` }; }
  async react() { /* recorded nowhere */ }
}

function setup(mode: 'table' | 'current', make?: () => StubSession) {
  const c = makeTeam(); c.runner.scripts = {};
  c.db.setSetting('guard', mode);
  const p = createProject(c.team, { name: 'Демо', goal: 'цель', executor: 'fake', start: false });
  c.db.update('projects', p.id, { signature: 'none' });
  const dev = c.team.agentsByRole(p.id, 'developer')[0]!; const pm = c.team.pm(p.id)!;
  const slack = new FakeSlack(); c.team.gateway.channels.set('slack', slack);
  const ivan = createPersona(c.team, { name: 'Иван Тестов', channel: 'slack', address: 'U0IVAN0001' });
  c.team.gateway.setContact(dev.id, ivan.id, 'approved');
  const h = stubHand(c.team, make ?? (() => {
    const s = new StubSession();
    s.answers.slack_send_message = () => ({ content: [{ type: 'text', text: JSON.stringify({ ok: true, channel: 'D0IVAN0001', ts: '1796133500.000100' }) }] });
    return s;
  }));
  const tool = async (agent: Agent, name: string, args: Record<string, unknown>) => {
    const r = await callTool(TOOLS.find((t) => t.name === name)!, { team: c.team, agent }, args);
    let out: any = r.text; try { out = JSON.parse(r.text); } catch { /* text */ }
    return { ...r, out };
  };
  const rows = () => c.db.all<GuardCheckRow>('guard_checks', "source = 'hand' AND agent_id <> 'hand' ORDER BY at, rowid");
  return { ...c, p, dev, pm, slack, ivan, ...h, tool, rows };
}

describe('texts to people always need the owner (task: "stay out of the table and always need owner approval")', () => {
  for (const mode of ['table'] as const) {
    it(`${mode}: a message_send stays pending even when the owner lifted the approval rule of its kind`, async () => {
      const s = setup(mode);
      s.team.gateway.setApprovalRule('question', '*', false);
      const r = await s.tool(s.dev, 'message_send', { persona: 'Иван Тестов', kind: 'question', text: 'Когда релиз?' });
      expect(r.isError).toBe(false);
      const m = s.db.one<{ id: string; status: string }>('messages', "kind = 'question' AND agent_id = ?", s.dev.id)!;
      // expected: the owner approves every text to people; actual: it leaves at once
      expect(m.status).toBe('pending_approval');
      expect(s.slack.sent).toHaveLength(0);
      expect(s.session()?.work() ?? []).toHaveLength(0);   // the hand was never even started
    });
  }

  it('table: a text sent without an approval is not logged as reviewed by the owner', async () => {
    const s = setup('table');
    s.team.gateway.setApprovalRule('question', '*', false);
    await s.tool(s.dev, 'message_send', { persona: 'Иван Тестов', kind: 'question', text: 'Когда релиз?' });
    const sends = s.rows().filter((r) => r.tool === 'slack_send_message');
    // whatever happened to the text, a guard row must not claim an approval the owner never gave
    for (const r of sends) expect(r.reviewedBy ?? null).toBeNull();
  });
});

describe('outside_call: small contracts', () => {
  it('people-facing by name: a write tool with a people word on an invented server is refused, a read-only one is not', () => {
    expect(isPeopleFacing('acme_notify_team')).toBe(true);
    expect(isPeopleFacing('ACME_Invite_Guest')).toBe(true);
    expect(isPeopleFacing('mcp__Acme_Notes__acme_publish_page')).toBe(true);
    expect(isPeopleFacing('acme_list_mentions', true)).toBe(false);
    expect(isPeopleFacing('acme_update_row')).toBe(false);
    // the fixed list wins over a read-only hint
    expect(isPeopleFacing('slack_send_message', true)).toBe(true);
  });

  it('a people word tool without readOnly through outside_call is refused and does not reach the hand, in both modes', async () => {
    for (const mode of ['table', 'current'] as const) {
      const s = setup(mode, () => {
        const st = new StubSession();
        st.servers.push({ name: 'Acme CRM', status: 'connected', tools: [{ name: 'crm_notify_contact' }, { name: 'crm_get_contact', annotations: { readOnly: true } }] });
        return st;
      });
      const r = await s.tool(s.dev, 'outside_call', { server: 'Acme CRM', tool: 'crm_notify_contact', params: { id: 'c1', text: 'привет' }, why: 'сообщить клиенту' });
      expect(r.out.status).toBe('refused');
      expect(r.out.reason).toContain('message_send');
      expect(s.session().work()).toHaveLength(0);
      expect(s.rows().at(-1)).toMatchObject({ decision: 'refuse', outcome: 'refused', server: 'Acme CRM', tool: 'crm_notify_contact' });
    }
  });

  it('the annotations decide the class; destructive wins; missing ones are ext.send', () => {
    expect(classOfTool({ readOnly: true })).toBe('ext.read');
    expect(classOfTool({ readOnly: false })).toBe('ext.send');
    expect(classOfTool({})).toBe('ext.send');
    expect(classOfTool(undefined)).toBe('ext.send');
    expect(classOfTool({ readOnly: true, destructive: true })).toBe('ext.irreversible');
  });

  it('a secret in params never lands in guard_checks (ask row and run row), in current mode', async () => {
    const s = setup('current');
    const secret = 'nk-выдуманный-ключ-0123456789';
    s.team.secrets = { names: () => ['NOTES_KEY'], get: (n: string) => (n === 'NOTES_KEY' ? secret : undefined) } as never;
    const r = await s.tool(s.dev, 'outside_call', { server: 'Acme Notes', tool: 'notes_search', params: { q: secret, nested: [{ k: secret }] }, why: `найти ${secret}` });
    expect(r.out.status).toBe('pending_approval');
    await s.team.gateway.approve(r.out.request_id);
    expect(s.rows().map((x) => x.outcome)).toEqual(['pending', 'ok']);
    for (const row of s.rows()) { expect(row.command).not.toContain(secret); expect(row.why ?? '').not.toContain(secret); }
    expect(s.session().work()).toEqual([{ tool: 'mcp__Acme_Notes__notes_search', args: { q: secret, nested: [{ k: secret }] } }]);
  });
});

describe('module load order', () => {
  it('tools.ts, gateway.ts, team.ts and hand.ts load on their own (no import cycle at module level)', async () => {
    const { execFileSync } = await import('node:child_process');
    for (const f of ['src/tools.ts', 'src/gateway.ts', 'src/team.ts', 'src/hand.ts', 'src/approvals.ts', 'src/hand-slack.ts', 'src/runtime.ts']) {
      execFileSync(process.execPath, ['--import', 'tsx', '--disable-warning=ExperimentalWarning', '-e', `await import('./${f}')`], { stdio: 'pipe' });
    }
  }, 60_000);
});

describe('texts to people after the owner approves them in table mode', () => {
  it('the hand sends them and the row is the owner\'s approval', async () => {
    const s = setup('table');
    s.team.gateway.setApprovalRule('question', '*', false);
    await s.tool(s.dev, 'message_send', { persona: 'Иван Тестов', kind: 'question', text: 'Когда релиз?' });
    const m = s.db.one<{ id: string }>('messages', "kind = 'question' AND agent_id = ?", s.dev.id)!;
    expect((await s.team.gateway.approve(m.id)).status).toBe('sent');
    expect(s.rows().filter((r) => r.tool === 'slack_send_message')).toEqual([expect.objectContaining({ decision: 'ask_owner', reviewedBy: 'owner', requestId: m.id })]);
  });
});
