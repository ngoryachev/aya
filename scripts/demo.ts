// A playable demo without Claude and without sdlc: scripted agents and a fake executor behind the real server and UI.
//   npx tsx scripts/demo.ts [port]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { FakeCompressModel, makeTeam, plainAnswer, type Script } from '../test/fakes.js';
import { MemoryCompressor } from '../src/memory/compress.js';
import type { PassInput } from '../src/memory/schema.js';
import { createHttpApp, ensureToken } from '../src/http.js';
import { createPersona, createProject } from '../src/seed.js';
import { OWNER } from '../src/team.js';
import { scheduleArchive } from '../src/archive.js';
import { checkRow } from '../src/guard/hook.js';
import { callHash } from '../src/guard/decide.js';
import { addDays, localDay } from '../src/pauses.js';

const c = makeTeam();
const port = Number(process.argv[2] ?? 7460);
const self = { klass: 'process', reversible: true, importance: 'low', confidence: 0.85, proposed_pivotal: false, proposed_decider: { kind: 'self' } };

const pm: Script = async (w, call) => {
  if (w.reason === 'project_started') {
    const a = await call('task_create', { title: 'Модель данных заказов', description: 'Спроектировать хранение заказов и позиций. Критерий готовности: миграция и тесты.' });
    const b = await call('task_create', { title: 'API заказов', description: 'Эндпоинты создания и чтения заказа.', depends_on: [a.id] });
    await call('task_create', { title: 'Экспорт заказов в CSV', description: 'Выгрузка за период.', depends_on: [b.id] });
  }
  if (w.reason === 'external_issue') await call('task_create', { title: `Задача из трекера ${w.payload.key}`, description: 'Перенесена из трекера компании.', external_key: w.payload.key });
  if (w.reason === 'tasks_to_package') {
    const ready = (await call('task_list', { status: 'verify' })).filter((t: any) => !t.package && !t.goal);
    if (!ready.length) return;
    const p = await call('package_create', { title: 'Заказы: модель и API', task_ids: ready.map((t: any) => t.id), notes: 'Проверить создание и чтение заказа.' });
    const s = await call('style_guide', { persona: 'Тестировщики' });
    await call('message_send', { persona: 'Тестировщики', kind: 'qa_handoff', text: `Добрый день! Готов пакет «Заказы: модель и API». PR: ${ready.map((t: any) => t.pr_url).join(', ')}. Просим проверить создание и чтение заказа.`, style_version: s.style_version });
    await call('package_mark_sent', { package_id: p.package_id });
  }
  if (w.reason === 'message_reply') { const pk = c.db.query<{ id: string }>("SELECT id FROM packages WHERE status = 'sent'")[0]; if (pk) await call('package_result', { package_id: pk.id, passed: true, notes: 'Тестировщики подтвердили.' }); }
};
const techlead: Script = async (w, call) => {
  if (w.reason === 'tasks_to_assign') { let i = 0; for (const t of await call('task_list', { status: 'open' })) if (t.ready && !t.assignee && !t.goal) await call('task_assign', { task_id: t.id, assignee: i++ % 2 ? 'Дима' : 'Даша' }); }
  if (w.reason === 'checkpoint') await call('checkpoint_answer', { checkpoint_id: w.payload.checkpointId, decision: 'approve', comment: 'План покрывает задачу, лишнего нет.', rationale: 'План соответствует описанию задачи и принятому решению по формату идентификаторов.', ...self });
};
const developer: Script = async (w, call) => {
  if (w.reason === 'task_assigned') {
    const t = await call('task_get', { task_id: w.payload.taskId });
    if (t.goal) return;   // the goal's tasks are seeded in their states below and stay there
    if (t.title.startsWith('Модель данных')) {
      await call('task_intake', { task_id: t.id, ready: false, gaps: [{ what: 'Формат идентификаторов заказа', resolution: 'human', note: 'От него зависит схема и публичный API' }, { what: 'Какая СУБД в проекте', resolution: 'self', note: 'Посмотрел в репозитории: PostgreSQL' }] });
      await call('decision_propose', { title: 'Формат идентификаторов заказа', context: 'Проектируем модель заказов. Идентификатор попадёт в публичный API и в ссылки. Поменять его после запуска дорого.', options: [{ key: 'A', label: 'UUID v7', consequences: 'Не раскрывает число заказов, генерируется на клиенте. Длиннее в ссылках.' }, { key: 'B', label: 'Числовой автоинкремент', consequences: 'Короткий и привычный. Раскрывает объём заказов, привязан к базе.' }], recommendation: 'A', rationale: 'Идентификатор публичный, а объём заказов раскрывать не хочется.', task_id: t.id, klass: 'api', reversible: false, importance: 'high', confidence: 0.65, proposed_pivotal: true, proposed_decider: { kind: 'persona', name: 'Олег' } });
      return;
    }
    await call('task_intake', { task_id: t.id, ready: true, gaps: [] });
    await call('executor_start', { task_id: t.id, prompt: t.description });
  }
  if (w.reason === 'decision_send_package') {
    const s = await call('style_guide', { persona: 'Олег' });
    await call('message_send', { persona: 'Олег', kind: 'decision_package', decision_id: w.payload.decisionId, style_version: s.style_version, text: 'Уважаемый Олег! Просим вас помочь с выбором формата идентификаторов заказа. Вариант A: UUID v7 (не раскрывает объём, длиннее в ссылках). Вариант B: числовой автоинкремент (короткий, раскрывает объём). Мы рекомендуем A. Ответьте, пожалуйста, ключом варианта и комментарием до конца дня.' });
  }
  if (w.reason === 'decision_resolved') {
    const d = await call('decision_get', { decision_id: w.payload.decisionId });
    if (!d.task) return;
    const t = await call('task_get', { task_id: d.task });
    if (t.executor) return;
    await call('task_intake', { task_id: d.task, ready: true, gaps: [] });
    await call('executor_start', { task_id: d.task, prompt: `${t.description}\nФормат идентификаторов: вариант ${d.chosen}.` });
  }
};
c.runner.scripts = { pm, techlead, developer };

const oleg = createPersona(c.team, { name: 'Олег Петров', title: 'Архитектор платформы', expertise: 'Контракты API, модель данных, интеграции', address: '@oleg', classesRequired: ['api', 'data'], classesAdvisory: ['architecture'], responseHours: 24, notes: 'Предпочитает короткие сообщения на «ты».' });
createPersona(c.team, { name: 'Тестировщики', title: 'Канал тестирования', expertise: 'Приёмка готовых изменений', address: '#qa-orders' });
createPersona(c.team, { name: 'Анна Соколова', title: 'Дизайнер продукта', expertise: 'Интерфейс, тексты, сценарии', address: '@anna', classesAdvisory: ['product'] });
(c.team.gateway.tracker as any).create({ key: 'DEMO-7', project: 'DEMO', title: 'Заказы: первая версия', description: 'Нужны хранение, API и выгрузка заказов.' });
const project = createProject(c.team, { name: 'Сервис заказов', goal: 'Сделать первую версию сервиса заказов: модель данных, API и выгрузку в CSV.', repoPath: process.cwd(), executor: 'fake', trackerProject: 'DEMO' });
await seedGoal(project.id);
await seedMemory(project.id);
c.team.exec.startTicker(1500);
// as the service does: old rows go to the archive at start and once a day (the demo's rows are all fresh)
scheduleArchive(c.db);

/** A goal with three tracks and an assembly task, every kind of blocker and a paused task: the widget as the owner meets it. */
async function seedGoal(projectId: string) {
  const { team } = c;
  const pm = team.pm(projectId)!; const [dasha, dima] = team.agentsByRole(projectId, 'developer');
  const asDasha = { kind: 'agent' as const, id: dasha!.id }; const asDima = { kind: 'agent' as const, id: dima!.id };
  const goal = team.goals.create({ projectId, title: 'Первая версия в проде', doneCriterion: 'Покупатель оформляет и оплачивает заказ в проде, ошибок оплаты меньше 1%.', dueDate: '2026-12-25' }, OWNER);
  const mk = (title: string, description: string, deps: string[] = [], assignee?: string) => team.createTask({ projectId, title, description, dependsOn: deps, goalId: goal.id, assigneeId: assignee ?? null }, { kind: 'agent', id: pm.id });
  const schema = mk('Схема БД заказов и оплат', 'Таблицы заказов, позиций и платежей. Критерий: миграция проходит, тесты зелёные.', [], dasha!.id);
  const migr = mk('Миграции и тестовые данные', 'Миграции и сиды для стенда.', [schema.id], dasha!.id);
  const api = mk('API оформления заказа', 'POST /orders и GET /orders/:id, с валидацией корзины.', [migr.id], dima!.id);
  const idem = mk('Идемпотентность платежей', 'Повторный запрос оплаты не списывает деньги дважды.', [api.id], dima!.id);
  const acq = mk('Интеграция с эквайрингом банка', 'Платёжная форма банка, вебхук об оплате, возвраты.', [], dasha!.id);
  const receipts = mk('Фискальные чеки по 54-ФЗ', 'Чек через ОФД на каждую оплату и возврат.', [acq.id], dasha!.id);
  const monitor = mk('Мониторинг ошибок оплаты', 'Алерты на рост ошибок оплаты и на молчание вебхука.');
  const screen = mk('Экран оплаты в приложении', 'Экран с суммой, способом оплаты и статусом платежа.', [], dima!.id);
  const mail = mk('Письма о статусе заказа', 'Письмо покупателю: заказ принят, оплачен, отменён.', [screen.id]);
  const e2e = mk('Сквозной тест: заказ и оплата', 'Автотест на стенде: корзина → заказ → оплата → чек → письмо.', [idem.id, receipts.id, screen.id]);
  // two accepted in a row fold into «✓ 2»; the API waits for a check
  team.setTaskStatus(schema.id, 'done', asDasha, 'принято'); team.setTaskStatus(migr.id, 'done', asDasha, 'принято');
  team.setTaskStatus(api.id, 'verify', asDima);
  team.setTaskStatus(acq.id, 'in_progress', asDasha);
  // 🧭 a decision only the owner takes
  team.decisions.propose({ projectId, taskId: idem.id, agentId: dima!.id, title: 'Сколько хранить ключ идемпотентности', context: 'Ключ защищает от двойного списания при повторе запроса. Чем дольше храним, тем больше места и тем дольше нельзя повторить ту же оплату намеренно.', options: [{ key: 'A', label: '24 часа', consequences: 'Меньше данных; повтор через сутки пройдёт как новая оплата.' }, { key: 'B', label: '7 дней', consequences: 'Защита и от поздних повторов банка; таблица больше.' }], recommendation: 'B', rationale: 'Банк присылает повторные уведомления до трёх суток.', klass: 'api', reversible: false, importance: 'high', confidence: 0.6, proposedPivotal: true, proposedDecider: { kind: 'owner' } });
  // ✉️ a message waiting for the owner's approval
  team.gateway.setContact(pm.id, oleg.id, 'approved'); team.gateway.setContact(dasha!.id, oleg.id, 'approved');
  await team.gateway.submit({ agentId: pm.id, personaId: oleg.id, kind: 'status', taskId: api.id, text: 'Олег, API оформления заказа готово на стенде: POST /orders и GET /orders/:id. Посмотришь контракт до среды?' });
  // ⏳ a question that went out and has no answer yet
  const q = await team.gateway.submit({ agentId: dasha!.id, personaId: oleg.id, kind: 'question', taskId: acq.id, text: 'Олег, какой терминал банка брать для стенда: общий тестовый или выделенный под нас?' });
  await team.gateway.approve(q.id);
  // 📎 a reply in that thread with a file, waiting for the owner: the file goes out with the text as one message
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aya-demo-'));
  const file = path.join(dir, 'terminal-options.md'); fs.writeFileSync(file, '# Терминалы банка для стенда\n\n| Вариант | Плюсы | Минусы |\n|---|---|---|\n| Общий тестовый | сразу доступен | чужие платежи в логах |\n| Выделенный | чистые логи | заявка на неделю |\n');
  await team.gateway.submit({ agentId: dasha!.id, personaId: oleg.id, kind: 'question', taskId: acq.id, replyTo: q.id, attachment: file, text: 'Олег, сравнение двух вариантов в файле. Мне кажется, выделенный лучше, но он будет через неделю.' });
  // ↩ a reply, from the owner's Telegram, to a message of the person that aya does not have
  const tg = createPersona(team, { name: 'Тестовый Человек', title: 'Партнёр', channel: 'telegram', address: '555' });
  team.gateway.setContact(pm.id, tg.id, 'approved');
  await team.gateway.submit({ agentId: pm.id, personaId: tg.id, kind: 'question', replyToExternal: '1001', text: 'Да, в четверг в 11 удобно. Пришлю ссылку на встречу.' });
  // 🚧 blocked with a reason, 🧰 nothing to do it with, ⏸ the owner's pause
  team.setTaskStatus(receipts.id, 'blocked', asDasha, 'банк ещё не выдал тестовую кассу ОФД');
  team.reportGap(dima!.id, { taskId: monitor.id, what: 'Настроить алерты на ошибки оплаты', needed: 'доступ к проекту в Sentry и токен API' });
  team.setPause(mail.id, 'ждём выбора провайдера рассылок', OWNER);
  // its review day came yesterday: it is in the list "на пересмотр"; a ticket of the tracker is paused too, with news since
  team.db.update('pauses', team.pauses.forTask(team.task(mail.id))!.id, { reviewOn: addDays(localDay(), -1) });
  team.pauses.setTicket(projectId, 'DEMO-7', 'ждём решения заказчика по объёму первой версии', OWNER);
  await team.gateway.tracker.update('DEMO-7', { comment: 'Заказчик вернётся с ответом после праздников.', author: 'Анна Соколова' });
  // the PM's layout: tracks with short labels, 👥 somebody else's work before what it holds, the assembly before the goal
  const t = (x: { id: string }, label: string) => ({ kind: 'task' as const, taskId: x.id, label });
  team.goals.setLayout(goal.id, {
    tracks: [
      { title: 'Бэкенд', items: [t(schema, 'Схема БД'), t(migr, 'Миграции'), t(api, 'API заказа'), t(idem, 'Идемпотентность')] },
      { title: 'Оплата', items: [t(acq, 'Эквайринг'), t(receipts, 'Чеки 54-ФЗ'), t(monitor, 'Мониторинг оплат')] },
      { title: 'Клиент', items: [{ kind: 'external', id: 'ext-design', label: 'Макет экрана оплаты', who: 'Анна Соколова', note: 'обещала к пятнице', done: false, holds: screen.id }, t(screen, 'Экран оплаты'), t(mail, 'Письма о заказе')] },
    ],
    assembly: [{ taskId: e2e.id, label: 'Сквозной тест' }],
  }, { kind: 'agent', id: pm.id });
  await seedGuard(projectId, dasha!.id, dima!.id, acq.id);
}

/**
 * The guard's log in table mode: invented commands through the real classifier and the class table, as the agents'
 * working copies would log them, with what became of each; the level-1 ones stopped on cards (one explained by the
 * model, one already rejected). Made-up hosts only: a prod host with its folder and service, and a listed status page.
 */
async function seedGuard(projectId: string, dasha: string, dima: string, taskId: string) {
  c.team.guardHosts.setProdHost({ projectId, host: '203.0.113.10', folders: ['/srv/orders'], services: ['orders-api'] });
  c.team.guardHosts.addListed({ host: 'status.example.com', projectId });
  const commands: [string, string][] = [
    [dasha, 'npm test'], [dasha, 'git push origin feat/orders-api'], [dima, 'gh pr view 12'], [dima, 'git push origin main'],
    [dasha, 'curl -s https://example.org/a.json'], [dima, 'ssh deploy@203.0.113.10 "docker ps"'], [dasha, 'rm -rf /opt/demo/cache'],
    [dima, 'curl -H "Authorization: Bearer FAKE-demo-token" https://api.github.com/user'], [dasha, 'x=git; $x push'],
    [dima, 'ssh deploy@203.0.113.10 "tail -n 100 /srv/orders/app.log"'], [dima, 'ssh deploy@203.0.113.10 "systemctl restart orders-api"'],
    [dasha, 'ssh deploy@203.0.113.10 "cat /etc/hosts"'], [dasha, 'curl https://status.example.com/health'], [dima, 'gh pr view 14'],
  ];
  const start = Date.now() - 3_600_000;
  // every second level-3 row goes into the sample, so the demo shows some
  let roll = 0;
  const random = (c.team as { random: () => number }).random;
  (c.team as { random: () => number }).random = () => (roll++ % 2 ? 0.99 : 0);
  c.db.setSetting('guard', 'table');
  const stopped: { agentId: string; command: string; rowId: string; klass: string }[] = [];
  for (const [k, [agentId, command]] of commands.entries()) {
    const row = await checkRow(command, { agentId, role: 'developer', projectId, taskId, protectedBranches: ['main', 'master', 'develop'], cwd: '/opt/demo/work', secrets: [], mode: 'table',
      hosts: c.team.guardHosts.provider(projectId), table: { levels: () => c.team.guardTable.levels('developer', projectId) }, record: () => {}, branchOf: async () => 'feat/orders-api' }, `toolu_demo_${k}`);
    const decision = row.level === 3 ? 'run' : row.level === 2 ? 'run_review' : 'ask_owner';
    c.team.guardTable.record({ ...row, decision, at: new Date(start + k * 250_000).toISOString() });
    if (decision === 'ask_owner') stopped.push({ agentId, command, rowId: row.id, klass: row.class });
  }
  const hosts = (cmd: string) => (cmd.includes('203.0.113.10') ? ['203.0.113.10'] : cmd.includes('example.org') ? ['example.org'] : []);
  const cards = stopped.map((s) => c.team.guardCards.open({ agentId: s.agentId, role: 'developer', projectId, taskId, mode: 'table', klass: s.klass as never,
    call: { kind: 'shell', command: s.command }, hash: callHash({ kind: 'shell', command: s.command }, []), modelClass: null,
    description: 'Проверяю, что сервис заказов поднялся после выкладки', hosts: hosts(s.command), repo: 'orders' }, { why: 'уровень 1', guardRowId: s.rowId }));
  const restart = cards.find((x) => x.command.includes('systemctl restart'));
  if (restart) c.db.update('guard_cards', restart.id, { explanation: 'Перезапускает сервис orders-api на прод-хосте 203.0.113.10. Сервис будет недоступен несколько секунд; действие обратимо, данные не удаляются.', explainedAt: new Date().toISOString(), explainModel: 'claude-haiku-5-5' });
  const reject = cards.find((x) => x.command.startsWith('curl -s'));
  if (reject) c.team.guardCards.press(reject.id, 'reject', 'Внешние адреса не трогай, данные возьми из фикстур.');
  (c.team as { random: () => number }).random = random;
  const first = c.db.query<{ id: string }>('SELECT id FROM guard_checks WHERE level = 2 ORDER BY at LIMIT 1')[0];
  if (first) c.team.guardTable.markReviewed(first.id);
}

/**
 * Compressed memory, invented: the project's section live after two passes (a rule, body and index topics, a change,
 * a merge, a dispute waiting for the owner) and a rejected pass with its entry still in the tail; a developer's
 * section after its first pass, waiting for the owner's look at the rules. «Сжать сейчас» answers with a plain pass.
 */
async function seedMemory(projectId: string) {
  const { team } = c;
  const pm = team.pm(projectId)!; const [dasha] = team.agentsByRole(projectId, 'developer');
  const asPm = { kind: 'agent' as const, id: pm.id }; const asDasha = { kind: 'agent' as const, id: dasha!.id };
  const model = new FakeCompressModel();
  model.fallback = (input) => ({ output: plainAnswer(input), cost: 0.12 });
  const comp = new MemoryCompressor(team, model, { defaultModel: 'demo-model' });
  team.memory.compressor = comp;
  const none = { changes: [], merges: [], disputes: [], answers_applied: [], rule_conflicts: [] };
  const hashOf = (input: PassInput, part: string) => input.tail.find((e) => e.text.includes(part))!.hash;
  const to = (input: PassInput, map: [string, string][]) => input.tail.map((e) => ({ hash: e.hash, to: map.find(([part]) => e.text.includes(part))?.[1] ?? 'superseded' }));

  for (const [topic, text] of [
    ['выкладка', 'Выкладка на стенд по пятницам после 16:00, делает Даша.'],
    ['приёмка', 'Задачу принимают тестировщики из канала #qa-orders, без их «ок» задачу не закрываем.'],
    [null, 'Владелец: PR в ветку release сливает только он сам.'],
    ['идентификаторы', 'Идентификатор заказа — UUID v7, так решил Олег.'],
    ['csv', 'Экспорт в CSV: разделитель точка с запятой, кодировка UTF-8.'],
    ['стенд', 'Стенд: https://orders-stage.example.test, тестовые карты в вики проекта.'],
  ] as const) team.appendMemory('project', projectId, text, asPm, topic);
  model.answers.push((input) => ({ cost: 0.84, output: {
    topics: [
      { slug: 'deploy', title: 'Выкладка', summary: 'Когда и кто выкладывает на стенд', place: 'body', text: 'Выкладка на стенд по пятницам после 16:00, делает Даша.' },
      { slug: 'acceptance', title: 'Приёмка задач', summary: 'Кто принимает задачи и когда их закрывать', place: 'body', text: 'Задачу принимают тестировщики из канала #qa-orders. Без их «ок» задачу не закрываем.' },
      { slug: 'order-ids', title: 'Идентификаторы заказов', summary: 'Формат идентификатора заказа и кто его выбрал', place: 'index', text: 'Идентификатор заказа — UUID v7. Решение Олега Петрова.' },
      { slug: 'csv-export', title: 'Экспорт в CSV', summary: 'Формат файла выгрузки заказов', place: 'index', text: 'Разделитель — точка с запятой, кодировка UTF-8.' },
      { slug: 'stand', title: 'Стенд', summary: 'Адрес стенда и где тестовые карты', place: 'index', text: 'Стенд: https://orders-stage.example.test. Тестовые карты описаны в вики проекта.' },
    ],
    consumed: to(input, [['пятницам', 'deploy'], ['#qa-orders', 'acceptance'], ['release', 'rule'], ['UUID', 'order-ids'], ['CSV', 'csv-export'], ['Стенд', 'stand']]),
    rules_new: [{ text: 'PR в ветку release сливает только владелец.', source_hash: hashOf(input, 'release') }], ...none,
  } }));
  await comp.run('project', projectId, { trigger: 'now' });
  await team.memory.review('project', projectId);

  team.appendMemory('project', projectId, 'Выкладка на стенд теперь по вторникам, делает Даша.', asPm, 'выкладка-2');
  team.appendMemory('project', projectId, 'Бухгалтерия просит CSV без BOM, иначе ломается их импорт.', asPm, 'csv-bom');
  team.appendMemory('project', projectId, 'Анна: в CSV нужен BOM, иначе таблица открывает файл кракозябрами.', asDasha, 'csv-bom-2');
  model.answers.push((input) => ({ cost: 0.41, output: {
    topics: [
      { slug: 'deploy', title: 'Выкладка и стенд', summary: 'Когда и кто выкладывает, адрес стенда', text: 'Выкладка на стенд по вторникам, делает Даша.\n\nСтенд: https://orders-stage.example.test. Тестовые карты описаны в вики проекта.' },
      { slug: 'acceptance' }, { slug: 'order-ids' },
      { slug: 'csv-export', text: 'Разделитель — точка с запятой, кодировка UTF-8.\n\nСпорно: нужен ли BOM (бухгалтерия против, Анна за).' },
    ],
    consumed: to(input, [['вторникам', 'deploy'], ['BOM', 'csv-export']]), rules_new: [],
    changes: [{ kind: 'removed', topic: 'deploy', before: 'по пятницам после 16:00', after: 'по вторникам', reason: 'день выкладки сменился', source_ref: `entry:${hashOf(input, 'вторникам')}` }],
    merges: [{ from: ['stand'], to: 'deploy', reason: 'стенд нужен только для выкладки' }],
    disputes: [{ topic: 'csv-export', question: 'Нужен ли BOM в выгрузке CSV?', a: { text: 'Без BOM: так просит бухгалтерия.', source_ref: `entry:${hashOf(input, 'Бухгалтерия')}` }, b: { text: 'С BOM: иначе таблица показывает кракозябры.', source_ref: `entry:${hashOf(input, 'Анна')}` } }],
    answers_applied: [], rule_conflicts: [],
  } }));
  await comp.run('project', projectId, { trigger: 'now' });

  team.appendMemory('project', projectId, 'Автотесты на стенде запускаются сами после выкладки.', asDasha, 'автотесты');
  model.answers.push((input) => ({ cost: 0.2, output: { ...plainAnswer(input), consumed: [] } }));
  await comp.run('project', projectId, { trigger: 'now' });

  for (const text of ['Миграции лежат в db/migrations, запускать через make migrate.', 'Владелец: ветки называть feat/<задача>-<кратко>.', 'Олег Петров предпочитает короткие сообщения на «ты».']) team.appendMemory('agent', dasha!.id, text, asDasha);
  model.answers.push((input) => ({ cost: 0.3, output: {
    topics: [
      { slug: 'repo-layout', title: 'Устройство репозитория', summary: 'Где миграции и как их запускать', place: 'body', text: 'Миграции — в db/migrations, запуск: make migrate.' },
      { slug: 'people', title: 'Люди', summary: 'Как писать людям проекта', place: 'index', text: 'Олег Петров: короткие сообщения на «ты».' },
    ],
    consumed: to(input, [['Миграции', 'repo-layout'], ['ветки', 'rule'], ['Олег', 'people']]),
    rules_new: [{ text: 'Ветки называть feat/<задача>-<кратко>.', source_hash: hashOf(input, 'ветки') }], ...none,
  } }));
  await comp.run('agent', dasha!.id, { trigger: 'now' });
}

serve({ fetch: createHttpApp(c.team, c.runtime).fetch, port, hostname: '127.0.0.1' }, () => console.log(`demo: http://127.0.0.1:${port}/?t=${ensureToken(c.team)}`));
