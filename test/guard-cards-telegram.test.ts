import { afterEach, describe, expect, it, vi } from 'vitest';
import { gateFixture } from './guard-fixture.js';
import { act, guardCard, rejectOf, type Button } from '../src/approvals.js';
import { ownerAction, type BotApi, type BotUpdate } from '../src/bots.js';
import { OwnerNotifier } from '../src/notify.js';
import type { GrantRow } from '../src/guard/grants.js';

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const URL = 'http://aya.test';
const datas = (b: Button[][]) => b.flat().map((x) => x.data);

/** A Telegram that records what the bot sends, answers and edits. */
function fakeApi() {
  const sent: { text: string; buttons?: Button[][] }[] = []; const edited: string[] = []; const answered: string[] = [];
  const api: BotApi = {
    updates: async () => [], username: async () => 'own_bot', download: async () => '',
    target: () => ({ send: async (text, buttons) => { sent.push({ text, ...(buttons ? { buttons } : {}) }); } }),
    answer: async (_t, id, text) => { answered.push(`${id}:${text}`); },
    edit: async (_t, _c, _m, text) => { edited.push(text); },
  };
  return { api, sent, edited, answered, target: api.target('tok', 'chat') };
}
const press = (data: string): BotUpdate => ({ updateId: 1, chatId: 'chat', text: null, press: { id: 'cb1', data, messageId: 7, text: 'карточка' } });

describe('the guard card in Telegram', () => {
  it('shows the card\'s fields and only the answers cardOptions allows; button data within 64 bytes', async () => {
    const f = gateFixture();
    await f.run('sync-cache --all demo.example.test', { description: 'обновляю кэш' });
    const card = guardCard(f.team, f.cards()[0]!.id, URL)!;
    const c = f.cards()[0]!;
    expect(card.text).toContain(`Команда остановлена, карточка №${c.id}`);
    expect(card.text).toContain(`Агент: ${f.dev.alias} (developer)`);
    expect(card.text).toContain(`Задача: ${f.task.id} «Починить кэш»`);
    expect(card.text).toContain('репозиторий: app');
    expect(card.text).toContain('Класс: repo.write.bulk (дал парсер)');
    expect(card.text).toContain('охват bulk');
    expect(card.text).toContain('Объяснение агента: обновляю кэш');
    expect(card.text).toContain('sync-cache --all demo.example.test');
    expect(datas(card.buttons)).toEqual([`go:${c.id}`, `gt:${c.id}`, `ga:${c.id}`, `gr:${c.id}`, `ge:${c.id}`]);
    for (const d of datas(card.buttons)) expect(Buffer.byteLength(d)).toBeLessThanOrEqual(64);
  });

  it('an irreversible class: only Once (with reject and explain)', async () => {
    const f = gateFixture();
    f.classes.set('drop-branch old', 'repo.delete');
    await f.run('drop-branch old');
    const id = f.cards()[0]!.id;
    const card = guardCard(f.team, id, URL)!;
    expect(datas(card.buttons)).toEqual([`go:${id}`, `gr:${id}`, `ge:${id}`]);
    expect(card.text).toContain('доступно только «один раз»');
    // a hand-made press of what is not offered is refused on the server
    expect((await act(f.team, `gt:${id}`)).line).toBeNull();
    expect((await act(f.team, `gA:${id}`)).line).toBeNull();
    expect((await act(f.team, `ga:${id}`)).card).toBeUndefined();
    expect(f.cards()[0]!.status).toBe('open');
  });

  it('without a task the card says so, not that the class allows only Once', async () => {
    const f = gateFixture();
    f.classes.set('$DEMO_CMD x', 'unknown');
    await f.run('$DEMO_CMD x', { taskId: null });
    const card = guardCard(f.team, f.cards()[0]!.id, URL)!;
    expect(card.text).toContain('Нет открытой задачи: «на задачу» недоступно.');
    expect(card.text).not.toContain('доступно только «один раз»');
    expect(f.team.guardCards.view(f.cards()[0]!).onlyOnce).toBe(false);
  });

  it('presses: once, for this task, and an answered card is settled', async () => {
    const f = gateFixture();
    await f.run('sync-cache --a'); await f.run('sync-cache --b');
    const [a, b] = f.cards();
    expect(await act(f.team, `go:${a!.id}`)).toEqual({ note: '✅ Разрешено один раз', line: '✅ Разрешено один раз' });
    expect((await act(f.team, `gt:${b!.id}`)).line).toBe('📌 Разрешено на задачу');
    expect(f.db.all<GrantRow>('guard_grants').map((g) => g.kind).sort()).toEqual(['once', 'task']);
    expect((await act(f.team, `go:${a!.id}`)).line).toMatch(/^Уже не ждёт/);
  });

  it('a reply to the card rejects it with that comment, which reaches the agent', async () => {
    const f = gateFixture();
    await f.run('sync-cache --all');
    const id = f.cards()[0]!.id;
    const card = guardCard(f.team, id, URL)!;
    expect(rejectOf(datas(card.buttons))).toBe(`gr:${id}`);
    const t = fakeApi();
    expect(await ownerAction(f.team, t.api, 'tok', 'chat', t.target, { updateId: 2, chatId: 'chat', text: 'не трогай общий кэш', replyTo: datas(card.buttons) } as BotUpdate)).toBe(true);
    expect(f.cards()[0]).toMatchObject({ status: 'rejected', comment: 'не трогай общий кэш' });
    expect(t.sent.at(-1)!.text).toBe('❌ Отклонено: не трогай общий кэш');
    expect(f.runtime.wakePrompt(f.wakes('guard_card').at(-1)!)).toContain('Комментарий владельца: не трогай общий кэш');
  });

  it('the reject button without a reply rejects without a comment', async () => {
    const f = gateFixture();
    await f.run('sync-cache --all');
    const t = fakeApi();
    await ownerAction(f.team, t.api, 'tok', 'chat', t.target, press(`gr:${f.cards()[0]!.id}`));
    expect(f.cards()[0]).toMatchObject({ status: 'rejected', comment: 'Владелец отклонил без комментария.' });
    expect(t.edited.at(-1)).toContain('❌ Отклонено');
  });

  it('Allow always asks for a confirmation first (ga → a card with gA), then turns it on', async () => {
    const f = gateFixture();
    f.classes.set('restart-service demo', 'prod.change');
    await f.run('restart-service demo');
    const id = f.cards()[0]!.id;
    const t = fakeApi();
    await ownerAction(f.team, t.api, 'tok', 'chat', t.target, press(`ga:${id}`));
    expect(f.cards()[0]!.status).toBe('open');
    const confirm = t.sent.at(-1)!;
    expect(confirm.text).toContain('Разрешать всегда класс «prod.change»?');
    expect(datas(confirm.buttons!)).toEqual([`gA:${id}`]);
    await ownerAction(f.team, t.api, 'tok', 'chat', t.target, press(`gA:${id}`));
    expect(f.cards()[0]!.status).toBe('always');
    expect(f.db.query<{ a: number }>("SELECT allow_always a FROM guard_classes WHERE klass = 'prod.change'")[0]!.a).toBe(1);
  });

  it('Explain: the model gets only the masked text; its opinion is kept apart and changes no level or status', async () => {
    const f = gateFixture();
    await f.run('sync-cache --token demo-secret-value-123');
    const id = f.cards()[0]!.id;
    const level = f.lastParser().level;
    const asked: string[] = [];
    f.team.guardCards.explainer = { model: 'stub-model', explain: async (text) => { asked.push(text); return 'Обновляет общий кэш на демо-хосте.'; } };
    const t = fakeApi();
    await ownerAction(f.team, t.api, 'tok', 'chat', t.target, press(`ge:${id}`));
    expect(asked).toEqual(['sync-cache --token ***']);
    expect(t.sent.at(-1)!.text).toContain('мнение модели');
    expect(t.sent.at(-1)!.text).toContain('Обновляет общий кэш на демо-хосте.');
    expect(f.cards()[0]).toMatchObject({ status: 'open', explanation: 'Обновляет общий кэш на демо-хосте.', explainModel: 'stub-model' });
    expect(f.lastParser()).toMatchObject({ level, decision: 'ask_owner' });
    expect(f.team.guardCards.options(f.cards()[0]!)).toEqual({ once: true, task: true, always: true, reject: true });
    expect(guardCard(f.team, id, URL)).not.toBeNull();
  });

  it('the owner\'s notifier sends a new card with its buttons; a repeat of the same command is not sent again', async () => {
    const f = gateFixture();
    const sent: { text: string; buttons?: Button[][] }[] = [];
    const n = new OwnerNotifier(f.team, { send: async (text, buttons) => { sent.push({ text, ...(buttons ? { buttons } : {}) }); } }, URL, 60_000, { actions: true });
    await f.run('sync-cache --all');
    await f.run('sync-cache --all');
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.text).toContain(`карточка №${f.cards()[0]!.id}`);
    expect(datas(sent[0]!.buttons!)).toContain(`go:${f.cards()[0]!.id}`);
    n.close();
  });

  it('a chat without buttons gets a line linking to the console', async () => {
    const f = gateFixture();
    const sent: string[] = [];
    const n = new OwnerNotifier(f.team, { send: async (text) => { sent.push(text); } }, URL, 60_000);
    await f.run('sync-cache --all');
    await n.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('остановлена');
    expect(sent[0]).toMatch(/#guard/);
    n.close();
  });
});
