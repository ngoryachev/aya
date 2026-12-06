// A playable demo without Claude and without sdlc: scripted agents and a fake executor behind the real server and UI.
//   npx tsx scripts/demo.ts [port]
import { serve } from '@hono/node-server';
import { makeTeam, type Script } from '../test/fakes.js';
import { createHttpApp, ensureToken } from '../src/http.js';
import { createPersona, createProject } from '../src/seed.js';

const c = makeTeam();
const port = Number(process.argv[2] ?? 7460);
const self = { klass: 'process', reversible: true, importance: 'low', confidence: 0.85, proposed_pivotal: false, proposed_decider: { kind: 'self' } };

const pm: Script = async (w, call) => {
  if (w.reason === 'project_started') {
    const a = await call('task_create', { title: 'Модель данных заказов', description: 'Спроектировать хранение заказов и позиций. Критерий готовности: миграция и тесты.' });
    const b = await call('task_create', { title: 'API заказов', description: 'Эндпоинты создания и чтения заказа.', depends_on: [a.id] });
    await call('task_create', { title: 'Экспорт заказов в CSV', description: 'Выгрузка за период.', depends_on: [b.id] });
    // demo only: what the PM tells the owner at once, and what the team has no means for
    await call('owner_report', { text: 'Разобрал цель на три задачи: модель данных, API и выгрузку в CSV. API ждёт модель, выгрузка ждёт API. Срок первой версии по оценке команды: две недели.' });
    await call('gap_report', { what: 'Оценить объём заказов в боевой базе, чтобы выбрать формат выгрузки', needed: 'Доступа на чтение к боевой базе заказов или её свежей копии: у команды нет ни того, ни другого' });
  }
  if (w.reason === 'external_issue') await call('task_create', { title: `Задача из трекера ${w.payload.key}`, description: 'Перенесена из трекера компании.', external_key: w.payload.key });
  if (w.reason === 'tasks_to_package') {
    const ready = (await call('task_list', { status: 'verify' })).filter((t: any) => !t.package);
    if (!ready.length) return;
    const p = await call('package_create', { title: 'Заказы: модель и API', task_ids: ready.map((t: any) => t.id), notes: 'Проверить создание и чтение заказа.' });
    const s = await call('style_guide', { persona: 'Тестировщики' });
    await call('message_send', { persona: 'Тестировщики', kind: 'qa_handoff', text: `Добрый день! Готов пакет «Заказы: модель и API». PR: ${ready.map((t: any) => t.pr_url).join(', ')}. Просим проверить создание и чтение заказа.`, style_version: s.style_version });
    await call('package_mark_sent', { package_id: p.package_id });
  }
  if (w.reason === 'message_reply') { const pk = c.db.query<{ id: string }>("SELECT id FROM packages WHERE status = 'sent'")[0]; if (pk) await call('package_result', { package_id: pk.id, passed: true, notes: 'Тестировщики подтвердили.' }); }
};
const techlead: Script = async (w, call) => {
  if (w.reason === 'tasks_to_assign') { let i = 0; for (const t of await call('task_list', { status: 'open' })) if (t.ready && !t.assignee) await call('task_assign', { task_id: t.id, assignee: i++ % 2 ? 'Дима' : 'Даша' }); }
  if (w.reason === 'owner_note') await call('owner_report', { text: 'Сборка в CI стала идти 14 минут вместо 6: тесты базы гоняются без кэша. Предлагаю вынести их в отдельный этап, это решение за мной, если не возражаешь.' });
  if (w.reason === 'checkpoint') await call('checkpoint_answer', { checkpoint_id: w.payload.checkpointId, decision: 'approve', comment: 'План покрывает задачу, лишнего нет.', rationale: 'План соответствует описанию задачи и принятому решению по формату идентификаторов.', ...self });
};
const developer: Script = async (w, call) => {
  if (w.reason === 'owner_note') {
    await call('owner_report', { text: 'Нашла в репозитории старую миграцию заказов, которая не откатывается: она удаляет колонку без резервной копии. Новую миграцию сделала обратимой, а старую лучше не трогать до решения по формату идентификаторов.' });
    await call('gap_report', { what: 'Проверить откат миграции на настоящих данных заказов', needed: 'Снимка боевой базы или стенда с обезличенными данными: на пустой схеме потерю данных не увидеть' });
  }
  if (w.reason === 'task_assigned') {
    const t = await call('task_get', { task_id: w.payload.taskId });
    if (t.title.startsWith('Модель данных')) {
      await call('task_intake', { task_id: t.id, ready: false, gaps: [{ what: 'Формат идентификаторов заказа', resolution: 'human', note: 'От него зависит схема и публичный API' }, { what: 'Какая СУБД в проекте', resolution: 'self', note: 'Посмотрел в репозитории: PostgreSQL' }] });
      await call('decision_propose', { title: 'Формат идентификаторов заказа', context: 'Проектируем модель заказов. Идентификатор попадёт в публичный API и в ссылки. Поменять его после запуска дорого.', options: [{ key: 'A', label: 'UUID v7', consequences: 'Не раскрывает число заказов, генерируется на клиенте. Длиннее в ссылках.' }, { key: 'B', label: 'Числовой автоинкремент', consequences: 'Короткий и привычный. Раскрывает объём заказов, привязан к базе.' }], recommendation: 'A', rationale: 'Идентификатор публичный, а объём заказов раскрывать не хочется.', task_id: t.id, klass: 'api', reversible: false, importance: 'high', confidence: 0.65, proposed_pivotal: true, proposed_decider: { kind: 'persona', name: 'Олег' } });
      return;
    }
    await call('task_intake', { task_id: t.id, ready: true, gaps: [] });
    if (t.title.startsWith('API')) await call('gap_report', { what: 'Прогнать нагрузочный тест API заказов перед сдачей', needed: 'Инструмента нагрузочного тестирования (k6 или похожего) и стенда, где его можно запускать', task_id: t.id });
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
// demo only: the answers to the owner's assignments read like an agent's answer, with markdown
const ANSWERS: Record<string, string> = {
  pm: '## Статус фиксов\n\nПо трём задачам проекта:\n\n| Задача | Статус | Кто |\n|---|---|---|\n| Модель данных заказов | ждёт решения по идентификаторам | Даша |\n| API заказов | в работе у исполнителя | Дима |\n| Экспорт в CSV | ждёт API | — |\n\n**Риск:** решение по формату идентификаторов задерживает модель. Олег обычно отвечает за сутки.\n\n- если ответа не будет к утру, напомню ему\n- после решения модель займёт около дня',
  techlead: '## Ревью API заказов\n\nПосмотрел план исполнителя и первые коммиты.\n\n1. Схема ответа совпадает с описанием задачи.\n2. Нет пагинации в списке заказов: попросил добавить `limit` и `cursor`.\n3. Тесты покрывают создание и чтение, ошибок валидации пока нет.\n\nИтог: **можно продолжать**, замечания уйдут исполнителю в следующей итерации.',
  developer: 'Проверила миграцию на копии схемы: применяется за 2 секунды, откат тоже работает. Индекс по `created_at` добавила, без него выгрузка за период шла полным просмотром таблицы.',
};
const run = c.runner.run.bind(c.runner);
c.runner.run = async (spec) => { const r = await run(spec); return spec.wakeups.some((w) => w.reason === 'owner_note') ? { ...r, costUsd: 0.04, text: ANSWERS[spec.role.name] ?? r.text } : r; };

createPersona(c.team, { name: 'Олег Петров', title: 'Архитектор платформы', expertise: 'Контракты API, модель данных, интеграции', address: '@oleg', classesRequired: ['api', 'data'], classesAdvisory: ['architecture'], responseHours: 24, notes: 'Предпочитает короткие сообщения на «ты».' });
createPersona(c.team, { name: 'Тестировщики', title: 'Канал тестирования', expertise: 'Приёмка готовых изменений', address: '#qa-orders' });
createPersona(c.team, { name: 'Анна Соколова', title: 'Дизайнер продукта', expertise: 'Интерфейс, тексты, сценарии', address: '@anna', classesAdvisory: ['product'] });
(c.team.gateway.tracker as any).create({ key: 'DEMO-7', project: 'DEMO', title: 'Заказы: первая версия', description: 'Нужны хранение, API и выгрузка заказов.' });
const project = createProject(c.team, { name: 'Сервис заказов', goal: 'Сделать первую версию сервиса заказов: модель данных, API и выгрузку в CSV.', repoPath: process.cwd(), executor: 'fake', trackerProject: 'DEMO' });
c.team.exec.startTicker(1500);

// demo only: something of every kind on the assignments page
const pmId = c.team.pm(project.id)!.id; const leadId = c.team.lead(project.id)!.id;
const dev = c.team.agents(project.id).find((a) => a.alias === 'Даша')!;
c.team.ownerNote(pmId, 'Задача от владельца. Выясни статус фиксов по проекту и что нас задерживает.');
c.team.ownerNote(leadId, 'Посмотри, как идёт API заказов, и скажи, нет ли там проблем.');
c.team.ownerNote(dev.id, 'Проверь, что миграция заказов откатывается без потери данных.');
c.team.decisions.propose({ projectId: project.id, agentId: leadId, title: 'Хранить ли удалённые заказы', context: 'Пользователь может удалить заказ. Можно стирать запись или помечать её удалённой: мягкое удаление сохраняет историю для поддержки, жёсткое проще и не держит лишних данных.', options: [{ key: 'A', label: 'Помечать удалённым', consequences: 'История сохраняется, в запросах нужен фильтр.' }, { key: 'B', label: 'Удалять запись', consequences: 'Проще, но поддержка не увидит удалённые заказы.' }], recommendation: 'A', rationale: 'Поддержке нужна история заказов.', klass: 'data', reversible: false, importance: 'medium', confidence: 0.7, proposedPivotal: false, proposedDecider: { kind: 'owner' } });
const anna = c.team.db.one<{ id: string }>('personas', 'name = ?', 'Анна Соколова')!;
const oleg = c.team.db.one<{ id: string }>('personas', 'name = ?', 'Олег Петров')!;
c.team.gateway.setContact(pmId, anna.id, 'approved');
c.team.gateway.submit({ agentId: pmId, personaId: anna.id, kind: 'question', text: 'Анна, привет! Для выгрузки заказов в CSV нужен экран выбора периода. Есть ли уже макет, или сделать по образцу отчётов?' })
  .then(() => c.team.gateway.submit({ agentId: pmId, personaId: anna.id, kind: 'status', text: 'Анна, коротко о заказах: модель данных ждёт решения по идентификаторам, API в работе. Макет экрана заказов понадобится через неделю.' }))
  .catch((e) => console.error('demo: message', e));
c.team.gateway.setContact(leadId, oleg.id, 'pending');

serve({ fetch: createHttpApp(c.team, c.runtime).fetch, port, hostname: '127.0.0.1' }, () => console.log(`demo: http://127.0.0.1:${port}/?t=${ensureToken(c.team)}`));
