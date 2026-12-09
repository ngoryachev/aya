// aya: the owner's console. No build step: plain DOM, one state read, live refresh over SSE.

let S = null;                       // the last /api/state
// a page may name what it shows: #goal/<id>, #decision/<id>, #task/<id>, #thread/<id>
const parseRoute = () => { const [page, ...rest] = (location.hash.slice(1) || 'overview').split('/'); return [page || 'overview', rest.join('/') || null]; };
let [route, routeArg] = parseRoute();
let W = null;                       // the widget of the goal on screen
const openRuns = new Set();         // accepted runs of the widget the owner unfolded
const openLines = new Set();        // task lines whose details are shown (a phone has no hover)
let feed = [];                      // events for the feed page
let dirty = false;                  // the owner is typing: do not redraw under their hands

const $ = (sel) => document.querySelector(sel);

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked' || k === 'selected' || k === 'disabled' || k === 'open') el[k] = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return el;
}

function toast(text, err) { const t = $('#toast'); t.textContent = text; t.className = err ? 'err' : ''; t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, err ? 6000 : 2200); }

// An action may take seconds (a message goes out through Slack): until it is over the page takes no other action, so a second click sends nothing twice.
let acting = 0;
async function api(method, path, body) {
  const action = method !== 'GET';
  if (action && acting) { toast('Предыдущее действие ещё выполняется'); throw new Error('busy'); }
  if (action) { acting++; document.body.classList.add('acting'); }
  try {
    const r = await fetch(`/api${path}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { toast(j.error || `${r.status}`, true); throw new Error(j.error || r.status); }
    return j;
  } finally { if (action) { acting--; if (!acting) document.body.classList.remove('acting'); } }
}
/** Run an action, then reload the state whatever the focus is. */
async function act(method, path, body, okText) { await api(method, path, body); dirty = false; if (okText) toast(okText); await load(true); }

const projectQuery = () => (S && S.projectId ? `?project=${S.projectId}` : '');
/**
 * The project is kept for this tab: another tab (a goal's board of another project, say) choosing its own must not
 * move this one. The last choice anywhere is what a new tab opens with.
 */
function chooseProject(id) { sessionStorage.setItem('aya.project', id); localStorage.setItem('aya.project', id); }
async function load(force) {
  const chosen = sessionStorage.getItem('aya.project') || localStorage.getItem('aya.project');
  S = await api('GET', `/state${chosen ? `?project=${chosen}` : ''}`);
  if (S.projectId) sessionStorage.setItem('aya.project', S.projectId);
  if (route === 'inbox') REQ = await api('GET', '/assignments');
  if (route === 'goal' && routeArg) await loadWidget();
  if (force || !dirty) render();
  else if (!$('#stale')) $('#top').append(h('button', { id: 'stale', class: 'primary', onclick: () => { dirty = false; load(true); } }, 'Есть обновления: показать'));
}

// ------------------------------------------------------------------ helpers
const agent = (id) => S.agents?.find((a) => a.id === id);
const role = (id) => S.roles.find((r) => r.id === id);
const persona = (id) => S.personas.find((p) => p.id === id);
const task = (id) => S.tasks?.find((t) => t.id === id);
const agentName = (id) => { const a = agent(id); return a ? `${a.alias} · ${role(a.roleId)?.title ?? ''}` : id; };
const time = (iso) => (iso ? new Date(iso).toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' }) : '');
const date = (iso) => (iso ? new Date(iso).toLocaleString('ru', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '');
const pct = (x) => (x == null ? '—' : `${Math.round(x * 100)}%`);
const STATUS_RU = { open: 'открыта', in_progress: 'в работе', blocked: 'заблокирована', verify: 'на приёмке', done: 'готова', cancelled: 'отменена', obsolete: 'неактуальна' };
const STATUS_CHIP = { in_progress: 'acc', blocked: 'bad', verify: 'warn', done: 'ok' };
const KIND_RU = { decision_package: 'пакет решения', question: 'вопрос', status: 'статус', qa_handoff: 'передача тестировщикам', tracker: 'комментарий в трекере', tracker_status: 'смена статуса в трекере', read: 'чтение Slack', review_mark: 'отметка ревью в канале', review_request: 'объявление PR в канале', thread_reply: 'ответ в тред канала' };
const MSG_RU = { pending_contact: 'ждёт утверждения контакта', pending_approval: 'ждёт одобрения', sent: 'отправлено', blocked: 'остановлено политикой', rejected: 'отклонено', received: 'получено' };
const IMPORTANCE_RU = { low: 'низкая', medium: 'средняя', high: 'высокая' };
const SCOPE_RU = { all: 'все сообщения', role: 'роль', persona: 'адресат' };

function deciderName(d, who) {
  if (!who) return '—';
  if (who.kind === 'self') return `сам ${agent(d.agentId)?.alias ?? 'агент'}`;
  if (who.kind === 'agent') return agentName(who.id);
  if (who.kind === 'persona') return persona(who.id)?.name ?? who.id;
  return 'владелец';
}
const optionLabel = (d, key) => { const o = d.options.find((x) => x.key === key); return o ? `${o.key}: ${o.label}` : key; };
const section = (title, count, ...kids) => [h('h2', {}, title, count != null ? h('span', { class: 'count' }, count) : null), ...kids];
const empty = (text) => h('div', { class: 'empty' }, text);
const field = (label, control) => h('div', {}, h('label', {}, label), control);
// a field the owner works with holds the page still: typing, clicking into it, dragging its corner, selecting or
// scrolling its text. The size he gave a text box is kept across redraws (by its text), so a long draft stays open.
const sizes = new Map();
const watch = (el) => {
  const hold = () => { dirty = true; };
  for (const ev of ['input', 'focus', 'pointerdown', 'wheel', 'touchstart']) el.addEventListener(ev, hold, { passive: true });
  if (el.tagName === 'TEXTAREA') {
    const key = `${route}|${el.placeholder}|${el.value.slice(0, 300)}`;
    const size = sizes.get(key); if (size) { el.style.height = size.h; if (size.w) el.style.width = size.w; }
    const keep = () => { if (el.style.height || el.style.width) sizes.set(key, { h: el.style.height, w: el.style.width }); };
    el.addEventListener('pointerup', keep); el.addEventListener('mouseup', keep);
    new ResizeObserver(() => { if (el.isConnected && el.offsetHeight) keep(); }).observe(el);
  }
  return el;
};

function attention() {
  if (!S.projectId) return { decisions: 0, messages: 0 };
  const d = S.decisions.filter((x) => x.status === 'candidate' || (x.status === 'awaiting' && x.decider?.kind === 'owner') || (x.needsReview && !x.reviewed && x.status === 'resolved')).length;
  const m = S.messages.filter((x) => x.status === 'pending_approval').length + S.contacts.filter((x) => x.status === 'pending').length;
  return { decisions: d, messages: m };
}

// ------------------------------------------------------------------ shell
const PAGES = [['overview', 'Обзор'], ['inbox', 'Поручения'], ['decisions', 'Решения'], ['messages', 'Сообщения'], ['tasks', 'Задачи'], ['team', 'Команда'], ['style', 'Стиль общения'], ['autonomy', 'Автономия'], ['knowledge', 'Знания'], ['feed', 'Лента'], ['world', 'Внешний мир']];

function render() {
  if (!S) return;   // a hash change before the first state read: the read draws the page
  const att = attention();
  $('#nav').replaceChildren(h('div', { class: 'brand' }, 'aya'), ...PAGES.map(([id, title]) => h('a', { href: `#${id}`, class: route === id ? 'on' : '' }, title, att[id] ? h('span', { class: 'badge' }, att[id]) : null)));
  const p = S.projects.find((x) => x.id === S.projectId);
  $('#top').replaceChildren(
    S.projects.length ? h('select', { onchange: (e) => { chooseProject(e.target.value); if (routeArg) location.hash = '#overview'; load(true); } }, S.projects.map((x) => h('option', { value: x.id, selected: x.id === S.projectId }, x.name))) : h('span', { class: 'muted' }, 'Проектов пока нет'),
    p ? h('span', { class: `chip ${p.status === 'active' ? 'ok' : 'warn'}` }, p.status === 'active' ? 'идёт' : 'на паузе') : null,
    p ? h('button', { onclick: () => act('PATCH', `/projects/${p.id}`, { status: p.status === 'active' ? 'paused' : 'active' }) }, p.status === 'active' ? 'Пауза' : 'Возобновить') : null,
    h('span', { class: 'spacer' }),
    p ? h('label', { class: 'inline' }, 'Сливает:', h('select', { onchange: (e) => act('PATCH', `/projects/${p.id}`, { mergeBy: e.target.value }, 'Изменено') }, h('option', { value: 'owner', selected: p.mergeBy === 'owner' }, 'я сам'), h('option', { value: 'techlead', selected: p.mergeBy === 'techlead' }, 'техлид'))) : null,
    p ? h('label', { class: 'inline', title: 'Кто принимает готовую работу. Люди: ПМ передаёт пакет тестировщикам. Сама команда: работе исполнителя хватает его фазы тестов, а то, что разработчик сделал сам, проверяет агент-тестировщик' }, 'Приёмка:', h('select', { onchange: (e) => act('PATCH', `/projects/${p.id}`, { acceptance: e.target.value }, 'Изменено') }, [['people', 'люди'], ['executor', 'сама команда']].map(([v, t]) => h('option', { value: v, selected: p.acceptance === v }, t)))) : null,
    p ? h('label', { class: 'inline', title: 'Как сливается PR, который разработчик открыл сам, без исполнителя' }, 'Способ слияния:', h('select', { onchange: (e) => act('PATCH', `/projects/${p.id}`, { mergeMethod: e.target.value }, 'Изменено') }, [['rebase', 'rebase'], ['squash', 'squash'], ['merge', 'merge']].map(([v, t]) => h('option', { value: v, selected: p.mergeMethod === v }, t)))) : null,
    p ? h('label', { class: 'inline', title: 'Что шлюз ставит перед сообщением агента человеку и перед комментарием в трекере' }, 'Подпись:', h('select', { onchange: (e) => act('PATCH', `/projects/${p.id}`, { signature: e.target.value }, 'Изменено') }, [['full', 'имя и роль'], ['role', 'только роль'], ['none', 'без подписи']].map(([v, t]) => h('option', { value: v, selected: p.signature === v }, t)))) : null,
    p ? h('button', { onclick: () => act('POST', '/sync', {}, 'Сверено с исполнителем') }, 'Сверить с исполнителем') : null,
    h('button', { onclick: () => { route = 'new'; render(); } }, 'Новый проект'),
  );
  const page = $('#page');
  const view = route === 'new' || !S.projectId ? newProject : (VIEWS[route] || VIEWS.overview);
  page.replaceChildren(...[view()].flat(Infinity).filter(Boolean));
}

window.addEventListener('hashchange', () => { [route, routeArg] = parseRoute(); dirty = false; render(); if (route === 'feed') loadFeed(); if (route === 'inbox') loadRequests(); if (route === 'goal') loadWidget().then(() => { if (route === 'goal') render(); }); });

/** The widget of the goal in the address; a goal of another project switches the console to that project. */
async function loadWidget() {
  // a goal that is not there (a stale link) must not stop the rest of the page from loading
  try { W = await api('GET', `/goals/${routeArg}/widget`); } catch { W = { missing: routeArg }; return; }
  if (S && W.goal.projectId !== S.projectId) { chooseProject(W.goal.projectId); S = await api('GET', `/state?project=${W.goal.projectId}`); }
}

// ------------------------------------------------------------------ pages
function newProject() {
  const f = { name: h('input', { type: 'text', class: 'wide', placeholder: 'Название' }), goal: h('textarea', { placeholder: 'Цель проекта: что должно получиться' }), repo: h('input', { type: 'text', class: 'wide', placeholder: '/путь/к/локальному/клону' }), exec: h('select', {}, h('option', { value: 'sdlc' }, 'sdlc')), pipe: h('input', { type: 'text', placeholder: 'по умолчанию' }), tracker: h('input', { type: 'text', placeholder: 'например DEMO' }), budget: h('input', { type: 'number', placeholder: 'без лимита', min: '1' }) };
  Object.values(f).forEach(watch);
  return [h('h1', {}, 'Новый проект'), h('div', { class: 'card' },
    field('Название', f.name), field('Цель', f.goal), field('Репозиторий (локальный путь)', f.repo),
    h('div', { class: 'row' }, field('Исполнитель', f.exec), field('Пайплайн исполнителя', f.pipe), field('Проект в трекере', f.tracker), field('Бюджет агентов, $', f.budget)),
    h('p', { class: 'muted small', style: 'margin-top:10px' }, 'Команда создаётся сразу: ПМ, техлид, архитектор и два разработчика. ПМ начнёт с разбора цели на задачи.'),
    h('div', { class: 'row', style: 'margin-top:10px' }, h('button', { class: 'primary', onclick: async () => {
      const p = await api('POST', '/projects', { name: f.name.value, goal: f.goal.value, repoPath: f.repo.value || null, executor: f.exec.value, pipeline: f.pipe.value || null, trackerProject: f.tracker.value || null, budgetUsd: f.budget.value ? Number(f.budget.value) : null });
      chooseProject(p.id); dirty = false; location.hash = '#overview'; route = 'overview'; await load(true);
    } }, 'Создать и запустить'), S.projectId ? h('button', { onclick: () => { route = 'overview'; render(); } }, 'Отмена') : null),
  )];
}

const VIEWS = {
  overview() {
    const m = S.metrics; const att = attention(); const p = S.projects.find((x) => x.id === S.projectId);
    const byStatus = {}; for (const t of S.tasks) byStatus[t.status] = (byStatus[t.status] || 0) + 1;
    const stat = (n, l, href) => h(href ? 'a' : 'div', { class: 'card stat', href, style: href ? 'text-decoration:none;color:inherit' : null }, h('div', { class: 'n' }, n), h('div', { class: 'l' }, l));
    const goals = (S.goals || []).filter((g) => g.status === 'active');
    return [
      h('h1', {}, p.name), h('p', { class: 'muted pre' }, p.goal),
      ...section('Требует твоего внимания', null, h('div', { class: 'grid' },
        stat(att.decisions, 'решений ждут тебя', '#decisions'), stat(att.messages, 'сообщений и контактов на одобрение', '#messages'),
        stat(S.tasks.filter((t) => t.status === 'blocked').length, 'задач заблокировано', '#tasks'), stat(S.checkpoints.filter((c) => c.status === 'open' || c.status === 'proposed').length, 'чекпоинтов исполнителя в работе'))),
      ...section('Цели', goals.length, goals.length ? h('div', { class: 'grid wide' }, goals.map(goalCard)) : h('div', { class: 'muted small' }, 'Активных целей нет. Завести цель можно на странице «Задачи».')),
      ...section('Задачи', S.tasks.length, h('div', { class: 'row' }, Object.keys(STATUS_RU).filter((s) => byStatus[s]).map((s) => h('span', { class: `chip ${STATUS_CHIP[s] || ''}` }, `${STATUS_RU[s]}: ${byStatus[s]}`)), !S.tasks.length ? empty('ПМ ещё не завёл задачи.') : null)),
      ...section('Репозитории', p.repos.length, projectRepos(p)),
      ...section('Интеграционные ветки', null, integrationBranches(p)),
      ...section('Каналы для ответов', null, writeChannels(p)),
      ...section('Канал ревью', null, reviewChannel(p)),
      ...section('Изоляция и бот проекта', null, projectPrivacy(p)),
      ...section('Память проекта', null, projectMemory(p)),
      ...section('Общая память', null, globalMemory()),
      ...section('Команда', null, h('div', { class: 'row' }, S.agents.map((a) => h('span', { class: 'chip' }, h('span', { class: `dot ${a.running ? 'working' : a.status === 'paused' ? 'paused' : ''}` }), ` ${a.alias} · ${role(a.roleId).title}${a.queued.length ? ` (в очереди ${a.queued.length})` : ''}`)))),
      ...section('Метрики', null, h('div', { class: 'grid' },
        stat(pct(m.selfAssessmentMatch), 'самооценка агентов совпала с твоей'), stat(pct(m.recommendationMatch), 'рекомендаций агентов принято'),
        stat(m.misses, 'пропусков: автономное решение, которое ты отменил'), stat(m.decisions.autonomous, 'решений принято автономно'),
        stat(m.expertRequests, 'обращений к экспертам'), stat(m.ownerActions, 'твоих действий'), stat(`$${m.spentUsd.toFixed(2)}`, 'расход агентов'))),
    ];
  },

  decisions() {
    const cand = S.decisions.filter((d) => d.status === 'candidate');
    const awaiting = S.decisions.filter((d) => d.status === 'awaiting');
    const review = S.decisions.filter((d) => d.status === 'resolved' && d.needsReview && !d.reviewed);
    const history = S.decisions.filter((d) => (d.status === 'resolved' && !(d.needsReview && !d.reviewed)) || d.status === 'cancelled');
    return [h('h1', {}, 'Решения'),
      ...section('Классифицировать', cand.length, cand.length ? cand.map((d) => decisionCard(d, 'classify')) : empty('Новых кандидатов нет.')),
      ...section('Ждут решающего', awaiting.length, awaiting.length ? awaiting.map((d) => decisionCard(d, 'await')) : empty('Нет.')),
      ...section('Приняты без тебя, посмотри', review.length, review.length ? review.map((d) => decisionCard(d, 'review')) : empty('Нет.')),
      ...section('История', history.length, history.length ? history.map((d) => decisionCard(d, 'history')) : empty('Пока пусто.')),
    ];
  },

  messages() {
    const contacts = S.contacts.filter((c) => c.status === 'pending');
    const pend = S.messages.filter((m) => m.status === 'pending_approval');
    const blocked = S.messages.filter((m) => m.status === 'blocked' || m.status === 'rejected');
    const rest = S.messages.filter((m) => ['sent', 'received', 'pending_contact'].includes(m.status));
    const kinds = Object.keys(KIND_RU);
    return [h('h1', {}, 'Сообщения'),
      ...section('Запросы контактов', contacts.length, contacts.length ? contacts.map((c) => h('div', { class: 'card attn row' },
        h('div', { class: 'grow' }, h('b', {}, agentName(c.agentId)), ' хочет писать: ', h('b', {}, persona(c.personaId)?.name), h('span', { class: 'muted' }, ` (${persona(c.personaId)?.title || 'без должности'})`)),
        h('button', { class: 'primary', onclick: () => act('POST', '/contacts', { agentId: c.agentId, personaId: c.personaId, status: 'approved' }, 'Контакт утверждён') }, 'Утвердить'),
        h('button', { class: 'danger', onclick: () => act('POST', '/contacts', { agentId: c.agentId, personaId: c.personaId, status: 'denied' }) }, 'Отклонить'))) : empty('Нет.')),
      ...section('Ждут одобрения', pend.length, pend.length ? pend.map(approvalCard) : empty('Нет.')),
      ...section('Остановлены или отклонены', blocked.length, blocked.length ? blocked.slice(0, 20).map((m) => h('div', { class: 'card' }, msgHead(m), h('div', { class: 'quote' }, m.draftText), m.violations.length ? h('div', { class: 'chip bad' }, m.violations.join('; ')) : null, m.rejectReason ? h('div', { class: 'chip bad' }, `Причина: ${m.rejectReason}`) : null)) : empty('Нет.')),
      ...section('Переписка', rest.length, rest.length ? rest.slice(0, 60).map((m) => h('div', { class: 'card' }, msgHead(m), h('div', { class: `quote ${m.direction === 'in' ? 'in' : ''}` }, m.finalText || m.draftText))) : empty('Пока пусто.')),
      ...section('Когда нужно твоё одобрение', null, h('div', { class: 'card scroll' }, h('table', {}, h('tr', {}, h('th', {}, 'Вид сообщения'), h('th', {}, 'Отправлено'), h('th', {}, 'Без твоих правок'), h('th', {}, 'Одобрение')),
        kinds.map((k) => { const st = S.messageStats.find((x) => x.kind === k); const rule = S.approvalRules.find((r) => r.kind === k && r.personaId === '*'); const req = rule ? rule.requireApproval : k !== 'read';
          return h('tr', {}, h('td', {}, KIND_RU[k]), h('td', {}, st?.sent ?? 0), h('td', {}, pct(st?.unedited)), h('td', {}, h('label', { class: 'inline' }, h('input', { type: 'checkbox', checked: req, onchange: (e) => act('POST', '/approval-rules', { kind: k, requireApproval: e.target.checked }) }), 'обязательно'))); })))),
    ];
  },

  tasks() {
    const roots = S.tasks.filter((t) => !t.parentId || !task(t.parentId));
    const f = { title: watch(h('input', { type: 'text', class: 'wide', placeholder: 'Заголовок' })), desc: watch(h('textarea', { placeholder: 'Описание' })) };
    return [h('h1', {}, 'Задачи'),
      roots.length ? roots.map((t) => taskNode(t)) : empty('Задач пока нет.'),
      h('details', {}, h('summary', {}, 'Добавить задачу самому'), h('div', { class: 'card' }, field('Заголовок', f.title), field('Описание', f.desc),
        h('div', { class: 'row', style: 'margin-top:10px' }, h('button', { class: 'primary', onclick: () => act('POST', '/tasks', { projectId: S.projectId, title: f.title.value, description: f.desc.value }, 'Задача создана') }, 'Создать')))),
      ...section('Цели', (S.goals || []).length, (S.goals || []).map((g) => h('div', { class: 'card row' }, h('a', { class: 'grow', href: `#goal/${g.id}` }, '🎯 ', g.title), g.dueDate ? h('span', { class: 'muted small' }, `срок: ${dueText(g.dueDate)}`) : null,
        h('span', { class: 'chip' }, `принято ${g.counts?.accepted ?? 0} из ${g.counts?.total ?? 0}`), goalStatus(g))), goalForm()),
      ...section('Пакеты для тестировщиков', S.packages.length, S.packages.length ? S.packages.map((p) => h('div', { class: 'card' }, h('b', {}, p.title), ' ', h('span', { class: `chip ${p.status === 'passed' ? 'ok' : p.status === 'failed' ? 'bad' : 'warn'}` }, { open: 'собирается', sent: 'у тестировщиков', passed: 'принят', failed: 'найдены дефекты' }[p.status]), h('div', { class: 'small muted' }, p.taskIds.map((id) => task(id)?.title ?? id).join(' · ')), p.notes ? h('div', { class: 'pre small' }, p.notes) : null)) : empty('Нет.')),
    ];
  },

  team() {
    const tree = (boss, depth) => S.agents.filter((a) => (a.reportsTo || null) === boss).map((a) => [agentCard(a, depth), tree(a.id, depth + 1)]);
    return [h('h1', {}, 'Команда'), ...section('Агенты', S.agents.length, h('p', { class: 'muted small' }, 'Вложенность показывает подчинение. Наверху владелец.'), tree(null, 0)),
      h('details', {}, h('summary', {}, 'Добавить агента'), agentForm()),
      ...section('Роли', S.roles.length, h('p', { class: 'muted small' }, 'Роль общая для всех проектов: её текст и память получает каждый агент этой роли.'), S.roles.map(roleCard), h('details', {}, h('summary', {}, 'Добавить роль'), roleForm())),
      ...section('Ключи', null, secretsCard()),
      ...section('Расписания', S.schedules.length, h('p', { class: 'muted small' }, 'Агент спит, пока его не разбудит событие. Расписание будит его по часам с твоим поручением. Время местное для машины, где работает сервис.'), S.schedules.map(scheduleCard), h('details', {}, h('summary', {}, 'Добавить расписание'), scheduleForm())),
      ...section('Люди', S.personas.length, S.personas.map(personaCard), h('details', {}, h('summary', {}, 'Добавить человека'), personaForm(null)))];
  },

  style() {
    const f = { text: watch(h('textarea', { placeholder: 'Например: без вступлений и благодарностей, сразу вопрос' })), scope: h('select', {}, Object.entries(SCOPE_RU).map(([k, v]) => h('option', { value: k }, v))), who: h('select', {}) };
    const fill = () => { const s = f.scope.value; f.who.replaceChildren(...(s === 'role' ? S.roles.map((r) => h('option', { value: r.id }, r.title)) : s === 'persona' ? S.personas.filter((p) => !p.isOwner).map((p) => h('option', { value: p.id }, p.name)) : [])); f.who.hidden = s === 'all'; };
    f.scope.addEventListener('change', fill); fill();
    const groups = { all: [], role: [], persona: [] }; for (const l of S.lessons) groups[l.scope].push(l);
    const who = (l) => (l.scope === 'role' ? role(l.scopeId)?.title : l.scope === 'persona' ? persona(l.scopeId)?.name : '');
    return [h('h1', {}, 'Стиль общения'), h('p', { class: 'muted' }, 'Правила, по которым агенты пишут людям. Они подставляются при составлении каждого сообщения, поэтому действуют сразу. Уроки появляются и из твоих правок при одобрении.'),
      h('div', { class: 'card' }, field('Новое правило', f.text), h('div', { class: 'row', style: 'margin-top:8px' }, 'Действует на:', f.scope, f.who, h('button', { class: 'primary', onclick: () => act('POST', '/lessons', { scope: f.scope.value, scopeId: f.scope.value === 'all' ? null : f.who.value, text: f.text.value }, 'Правило добавлено') }, 'Добавить'))),
      ...Object.entries(groups).map(([sc, list]) => section(`Охват: ${SCOPE_RU[sc]}`, list.length, list.length ? list.map((l) => { const t = watch(h('textarea', { value: l.text }));
        return h('div', { class: 'card', style: l.active ? null : 'opacity:.55' }, h('div', { class: 'row' }, who(l) ? h('span', { class: 'chip acc' }, who(l)) : null, h('span', { class: 'chip' }, { edit: 'из твоей правки', rule: 'правило', reject: 'из отклонения' }[l.source]), h('span', { class: 'muted small' }, date(l.createdAt))), t,
          l.before ? h('details', {}, h('summary', {}, 'Пример: было и стало'), h('div', { class: 'quote before' }, l.before), l.after ? h('div', { class: 'quote after' }, l.after) : null) : null,
          h('div', { class: 'row', style: 'margin-top:8px' }, h('button', { onclick: () => act('PATCH', `/lessons/${l.id}`, { text: t.value }, 'Сохранено') }, 'Сохранить текст'), h('button', { onclick: () => act('PATCH', `/lessons/${l.id}`, { active: !l.active }) }, l.active ? 'Выключить' : 'Включить'))); }) : empty('Нет.'))),
    ];
  },

  autonomy() {
    const classes = Object.keys(S.classes);
    const lvl = (roleId, k) => S.autonomyLevels.find((x) => x.roleId === roleId && x.klass === k)?.level ?? 1;
    const st = (roleId, k) => S.autonomy.find((x) => x.roleId === roleId && x.klass === k);
    const own = (roleId, k) => (S.projectAutonomy || []).find((x) => x.roleId === roleId && x.klass === k)?.level ?? null;
    const here = S.projects?.find((p) => p.id === S.projectId)?.name ?? 'этом проекте';
    return [h('h1', {}, 'Автономия'),
      h('p', { class: 'muted' }, 'Ступень 1: всё классифицируешь ты. Ступень 2: агент решает сам, ты видишь решение и можешь отменить. Ступень 3: полная автономия с выборочной проверкой. Необратимые решения всегда идут к тебе, на любой ступени.'),
      h('p', { class: 'muted' }, `Общая ступень действует во всех проектах. Для проекта «${here}» можно задать свою: она важнее общей.`),
      S.roles.map((r) => h('div', { class: 'card scroll' }, h('h3', {}, r.title), h('table', {}, h('tr', {}, h('th', {}, 'Класс решений'), h('th', {}, 'Ты классифицировал'), h('th', {}, 'Самооценка совпала'), h('th', {}, 'Рекомендация принята'), h('th', {}, 'Отменено тобой'), h('th', {}, 'Общая ступень'), h('th', {}, `В проекте «${here}»`)),
        classes.map((k) => { const s = st(r.id, k);
          return h('tr', {}, h('td', {}, S.classes[k]), h('td', {}, s?.classified ?? 0), h('td', {}, s?.classified ? `${s.matched} из ${s.classified}` : '—'), h('td', {}, s?.resolved ? `${s.recommended} из ${s.resolved}` : '—'), h('td', {}, s?.overridden ?? 0),
            h('td', {}, h('select', { onchange: (e) => act('POST', '/autonomy', { roleId: r.id, klass: k, level: Number(e.target.value) }, 'Ступень изменена') }, [1, 2, 3].map((n) => h('option', { value: n, selected: lvl(r.id, k) === n }, n)))),
            h('td', {}, h('select', { onchange: (e) => act('POST', '/autonomy', { roleId: r.id, klass: k, level: e.target.value ? Number(e.target.value) : null, projectId: S.projectId }, 'Ступень проекта изменена') }, [['', 'как общая'], [1, '1'], [2, '2'], [3, '3']].map(([v, t]) => h('option', { value: v, selected: (own(r.id, k) ?? '') === v }, t))))); })))),
    ];
  },

  inbox() {
    if (!REQ) return [h('h1', {}, 'Поручения'), empty('Загружаю…')];
    const L = { queued: ['в очереди', ''], running: ['в работе', 'acc'], done: ['есть ответ', 'ok'], failed: ['сбой', 'bad'], aborted: ['прервано', 'warn'] };
    const KIND = { decision: 'решение', message: 'сообщение на одобрение', contact: 'контакт на утверждение', merge: 'слияние', person: 'карточка человека' };
    const all = REQ.assignments; const shown = reqProject ? all.filter((x) => x.projectId === reqProject) : all;
    const projects = [...new Map(all.map((x) => [x.projectId, x.project])).entries()];
    const stat = (n, l, attn) => h('div', { class: `card stat ${attn ? 'attn' : ''}` }, h('div', { class: 'n' }, n), h('div', { class: 'l' }, l));
    const go = (w) => { chooseProject(w.projectId); location.hash = `#${w.page}`; load(true); };
    const row = (x) => { const [label, chip] = L[x.status] || [x.status, '']; const ask = x.text.replace(/^\s*(Задача от владельца|Ответ владельца|Решение владельца)[^.:]*[.:]\s*/, '');
          const gist = (x.answer.split('\n').map((l) => l.replace(/^[#>*\-\s]+/, '').replace(/[*`]/g, '').trim()).find((l) => l.length > 20) || '').slice(0, 220);
          const d = h('details', { class: 'card', open: reqOpen.has(x.id) }, h('summary', { style: 'cursor:pointer' }, h('button', { style: 'float:right;margin-left:8px', title: x.pinned ? 'Убрать из закреплённых' : 'Держать наверху, чтобы не уходило в историю', onclick: (e) => { e.preventDefault(); e.stopPropagation(); actHere('POST', `/assignments/${x.id}/pin`, { pinned: !x.pinned }, x.pinned ? 'Откреплено' : 'Закреплено'); } }, x.pinned ? 'Открепить' : 'Закрепить'), h('span', { class: `chip ${chip}` }, label), ' ', h('span', { class: 'chip acc' }, x.project), ' ', h('b', {}, x.agent), h('span', { class: 'muted small' }, ` ${x.role} · ${new Date(x.createdAt).toLocaleString('ru')}${x.answeredAt ? ` → ${time(x.answeredAt)}` : ''}${x.costUsd ? ` · $${x.costUsd.toFixed(2)}` : ''}`),
              h('div', { style: 'margin-top:6px' }, ask.length > 200 ? `${ask.slice(0, 200)}…` : ask), gist ? h('div', { class: 'muted small', style: 'margin-top:4px' }, `→ ${gist}`) : null),
            h('div', { class: 'quote small pre' }, x.text), x.error ? h('div', { class: 'chip bad' }, x.error.slice(0, 300)) : null, x.answer ? md(x.answer) : empty('Ответа ещё нет.'));
          d.addEventListener('toggle', () => { if (d.open) reqOpen.add(x.id); else reqOpen.delete(x.id); });
          return d; };
    const pinned = shown.filter((x) => x.pinned);
    return [h('h1', {}, 'Поручения'),
      h('p', { class: 'muted' }, 'Всё, что ты поручил агентам во всех проектах, и что они ответили. Строка раскрывается в полный ответ. Сверху то, что стоит, пока ты не решишь.'),
      h('div', { class: 'grid' }, stat(all.length, 'поручений всего'), stat(all.filter((x) => x.status === 'done').length, 'с ответом'), stat(all.filter((x) => x.status === 'running' || x.status === 'queued').length, 'в работе'),
        stat(REQ.waiting.length, 'ждёт тебя', REQ.waiting.length > 0), stat(REQ.gaps.length, 'нечем сделать', REQ.gaps.length > 0), stat(`$${all.reduce((n, x) => n + (x.costUsd || 0), 0).toFixed(2)}`, 'стоили ответы')),
      ...(REQ.waiting.length ? section('Ждёт тебя', REQ.waiting.length, REQ.waiting.map((w) => waitingCard(w, KIND, go))) : []),
      ...(REQ.reports.length ? section('Команда сообщает', REQ.reports.length, h('details', { open: true }, h('summary', {}, `Последнее: ${new Date(REQ.reports[0].at).toLocaleString('ru')}`),
        REQ.reports.map((r) => h('div', { class: 'card' }, h('div', { class: 'row' }, h('span', { class: 'chip acc' }, r.project), h('b', {}, r.agent), h('span', { class: 'muted small' }, new Date(r.at).toLocaleString('ru')), h('span', { class: 'grow' }), h('button', { title: 'Убрать из списка: разобрано или больше не нужно', onclick: () => actHere('POST', `/reports/${r.id}/settle`, {}, 'Снято') }, 'Разобрано')), h('div', { class: 'pre', style: 'margin-top:6px' }, r.text))))) : []),
      ...(REQ.gaps.length ? section('Команде нечем это сделать', REQ.gaps.length, h('p', { class: 'muted small' }, 'Здесь не вопросы к тебе, а то, чего не хватает самой aya: инструмента, параметра или доступа. Когда это добавлено, закрой запись: агентов разбудят, и работа продолжится.'),
        REQ.gaps.map((g) => { const note = watch(h('input', { type: 'text', class: 'wide', placeholder: 'Что изменилось (агенты это прочитают)' }));
          return h('div', { class: 'card attn' }, h('div', { class: 'row' }, h('span', { class: 'chip acc' }, g.project), h('span', { class: 'muted small' }, `${g.agent} · ${new Date(g.createdAt).toLocaleString('ru')}`)),
            h('div', { style: 'margin-top:6px' }, h('b', {}, g.what)), h('div', { class: 'small' }, `Не хватает: ${g.needed}`), g.task ? h('div', { class: 'small muted' }, `Задача: ${g.task}`) : null,
            h('div', { class: 'row', style: 'margin-top:8px' }, h('div', { class: 'grow' }, note), h('button', { onclick: () => actHere('POST', `/gaps/${g.id}/close`, { note: note.value || undefined }, 'Закрыто, агенты разбужены') }, 'Закрыть'))); })) : []),
      ...(REQ.atExecutor.length ? section('Сейчас у исполнителя', REQ.atExecutor.length, REQ.atExecutor.map((t) => h('div', { class: 'card row' }, h('span', { class: 'chip acc' }, t.project), h('span', { class: 'chip' }, t.executorStatus || ''), h('span', { class: 'grow' }, t.title), t.executorUrl ? h('a', { href: t.executorUrl, target: '_blank', rel: 'noopener' }, 'Открыть в sdlc') : null))) : []),
      ...(pinned.length ? section('Закреплённые', pinned.length, pinned.map(row)) : []),
      ...section('Поручения и ответы', shown.length - pinned.length,
        h('div', { class: 'row' }, [['', `Все (${all.length})`], ...projects.map(([id, name]) => [id, `${name} (${all.filter((x) => x.projectId === id).length})`])].map(([id, label]) => h('button', { class: id === reqProject ? 'primary' : '', onclick: () => { reqProject = id; render(); } }, label))),
        shown.filter((x) => !x.pinned).length ? shown.filter((x) => !x.pinned).map(row) : empty(shown.length ? 'Остальных нет: всё закреплено.' : 'Поручений пока не было. Написать агенту можно на странице «Команда».')),
    ];
  },

  knowledge() {
    const L = S.learning; const active = S.knowledge.filter((k) => k.status === 'active'); const reverted = S.knowledge.filter((k) => k.status === 'reverted');
    const file = h('input', { type: 'file', accept: 'application/json,.json' });
    const exportSetup = async () => { const data = await api('GET', '/setup/export'); const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })), download: `aya-setup-${new Date().toISOString().slice(0, 10)}.json` }); document.body.append(a); a.click(); a.remove(); };
    const importSetup = async () => { const f = file.files[0]; if (!f) return toast('Выбери файл настроек'); let data; try { data = JSON.parse(await f.text()); } catch { return toast('Это не JSON'); } const n = await api('POST', '/setup/import', data); toast(`Перенесено: ${Object.entries(n).filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join(', ') || 'нового не было'}`); await load(true); };
    return [h('h1', {}, 'Знания'),
      h('p', { class: 'muted' }, 'Раз в час aya читает твою новую обратную связь во всех проектах: отклонённые и поправленные сообщения, заметки агентам, изменённые решения. То, что не зависит от проекта, она записывает сюда сама: для всех агентов или для одной роли. Одобрять не нужно. Если выучено не то, отмени и назови причину: причина учитывается при следующем разборе.'),
      h('div', { class: 'card row' }, h('span', { class: 'grow small muted' }, L.lastRunAt ? `Последний разбор: ${new Date(L.lastRunAt).toLocaleString('ru')} — ${L.lastResult || ''}` : 'Разбора ещё не было.'),
        h('button', { disabled: !L.canLearn, onclick: async () => { toast('Разбираю обратную связь…'); const r = await api('POST', '/knowledge/learn', {}); toast(`Прочитано замечаний: ${r.read}, записано правил: ${r.added}`); await load(true); } }, 'Разобрать сейчас')),
      ...section('Выучено', active.length, active.length ? active.map(knowledgeCard) : empty('Пока ничего не выучено.')),
      ...section('Отменено тобой', reverted.length, reverted.length ? reverted.map(knowledgeCard) : empty('Нет.')),
      ...section('Перенос на другую машину', null, h('div', { class: 'card' }, h('p', { class: 'muted small' }, 'В файл попадает то, чему ты научил команду и что не привязано к проекту: общая память, память и тексты ролей, выученные правила, уроки стиля, ступени автономии. Урок стиля для отдельного человека переносится с его именем и на другой машине привяжется к человеку с тем же именем; если такого там нет, урок пропускается. Проекты, агенты, карточки людей, задачи и токены в файл не попадают, как и то, на чём основано каждое правило: там цитаты из переписки проекта. При загрузке добавляется то, чего здесь ещё нет; твои тексты ролей и ступени автономии берутся из файла.'),
        h('div', { class: 'row' }, h('button', { onclick: exportSetup }, 'Скачать настройки'), h('span', { class: 'grow' }), file, h('button', { onclick: importSetup }, 'Загрузить настройки')))),
    ];
  },

  feed() {
    return [h('h1', {}, 'Лента'), h('p', { class: 'muted' }, 'Всё, что происходит в проекте: кто, что и на каком основании сделал. Твои действия выделены.'),
      h('div', { class: 'card feed', id: 'feed' }, feed.length ? feed.slice().reverse().map((e) => h('div', { class: `ev ${e.actorKind}` }, h('span', { class: 't' }, time(e.ts)), h('span', { class: 'ty', title: e.type }, e.type), h('span', { class: 'tx' }, e.summary))) : empty('Событий пока нет.'))];
  },

  world() {
    const waiting = S.messages.filter((m) => m.direction === 'out' && m.status === 'sent' && m.personaId && !S.messages.some((x) => x.direction === 'in' && x.threadId === m.threadId && x.createdAt > m.sentAt));
    const f = { key: watch(h('input', { type: 'text', placeholder: 'DEMO-1' })), title: watch(h('input', { type: 'text', class: 'wide', placeholder: 'Заголовок' })), desc: watch(h('textarea', { placeholder: 'Описание задачи, как его написал бы человек' })) };
    return [h('h1', {}, 'Внешний мир'), h('p', { class: 'muted' }, 'Настоящие каналы пока не подключены. Здесь ты играешь за людей снаружи: отвечаешь на сообщения агентов и заводишь задачи в трекере компании.'),
      ...section('Сообщения, на которые ещё нет ответа', waiting.length, waiting.length ? waiting.map((m) => { const d = m.decisionId ? S.decisions.find((x) => x.id === m.decisionId) : null; const t = watch(h('textarea', { placeholder: `Ответ от имени: ${persona(m.personaId)?.name}` }));
        return h('div', { class: 'card' }, msgHead(m), h('div', { class: 'quote' }, m.finalText),
          d && d.status === 'awaiting' ? h('div', { class: 'row' }, 'Быстрый ответ:', d.options.map((o) => h('button', { onclick: () => { t.value = `Вариант ${o.key}. `; t.focus(); dirty = true; } }, `${o.key}: ${o.label}`))) : null,
          t, h('div', { class: 'row', style: 'margin-top:8px' }, h('button', { class: 'primary', onclick: () => act('POST', '/sim/reply', { messageId: m.id, text: t.value }, 'Ответ доставлен') }, 'Ответить'))); }) : empty('Нет.')),
      ...section('Трекер компании', S.tracker.length, S.tracker.length ? h('div', { class: 'card scroll' }, h('table', {}, h('tr', {}, h('th', {}, 'Ключ'), h('th', {}, 'Задача'), h('th', {}, 'Статус'), h('th', {}, 'Комментарии')),
        S.tracker.map((i) => h('tr', {}, h('td', {}, i.key), h('td', {}, h('b', {}, i.title), h('div', { class: 'small muted pre' }, i.description)), h('td', {}, h('span', { class: 'chip' }, i.status)), h('td', { class: 'small' }, i.comments.map((cm) => h('div', {}, cm.text))))))) : empty('Задач нет.'),
        h('div', { class: 'card' }, h('h3', {}, 'Завести задачу в трекере'), h('div', { class: 'row' }, field('Ключ', f.key), h('div', { class: 'grow' }, field('Заголовок', f.title))), field('Описание', f.desc),
          h('div', { class: 'row', style: 'margin-top:8px' }, h('button', { class: 'primary', onclick: () => act('POST', '/sim/tracker', { key: f.key.value.trim(), title: f.title.value, description: f.desc.value, projectId: S.projectId }, 'Задача заведена, ПМ уведомлён') }, 'Завести и сообщить ПМ')))),
    ];
  },

  // the progress to a goal: «Начало» on top, «Цель» at the bottom, a column per track, what holds the work right before what it holds
  goal() {
    if (W?.missing === routeArg) return [h('h1', {}, 'Цель'), empty('Такой цели нет.')];
    if (!W?.goal || W.goal.id !== routeArg) return [h('h1', {}, 'Цель'), empty('Загружаю…')];
    const g = W.goal; const c = W.counts;
    const layoutBy = g.layoutBy ? `${agent(g.layoutBy)?.alias ?? (g.layoutBy === 'owner' ? 'владелец' : g.layoutBy)}, ${date(g.layoutAt)}` : 'по зависимостям задач';
    return [
      h('div', { class: 'row', style: 'margin-bottom:6px' }, h('a', { href: '#overview' }, '← Обзор'), h('span', { class: 'grow' }), goalStatus(g)),
      h('h1', {}, '🎯 ', g.title),
      h('div', { class: 'row small', style: 'margin-bottom:12px' }, h('span', { class: 'chip ok' }, `принято ${c.accepted} из ${c.total}`), h('span', { class: `chip ${c.blockers ? 'warn' : ''}` }, `блокеров ${c.blockers}`), h('span', { class: `chip ${c.owner ? 'bad' : ''}` }, `из них ждут тебя ${c.owner}`), h('span', { class: 'muted' }, `раскладка: ${layoutBy}`)),
      h('div', { class: 'gw' },
        h('div', { class: 'gw-cap gw-start' }, 'Начало'),
        W.tracks.length ? h('div', { class: 'gw-tracks' }, W.tracks.map((tr) => h('div', { class: 'gw-track' }, tr.title ? h('div', { class: 'gw-title' }, tr.title) : null, tr.items.map(widgetItem)))) : empty('К цели пока не привязана ни одна задача.'),
        W.assembly.length ? h('div', { class: 'gw-assembly' }, h('div', { class: 'gw-title' }, 'Сборка'), W.assembly.map((x) => (x.kind === 'blocker' ? blockerBox(x) : h('div', { class: 'gw-asm' }, taskLine(x), x.waits.length ? h('div', { class: 'small muted' }, `ждёт ${x.waits.join(', ')}`) : null)))) : null,
        h('div', { class: 'gw-cap gw-goal' }, h('div', { class: 'gw-title' }, 'Цель'), h('b', {}, g.title), g.doneCriterion ? h('div', { class: 'small pre' }, g.doneCriterion) : null, g.dueDate ? h('div', { class: 'small muted' }, `срок: ${dueText(g.dueDate)}`) : null)),
      h('p', { class: 'small muted', style: 'margin-top:10px' }, Object.values(STATE).map(([i, n]) => `${i} ${n}`).join(' · '), h('br'), Object.values(BLOCKER).map(([i, n]) => `${i} ${n}`).join(' · ')),
    ];
  },

  // deep links: what a line of the widget leads to
  decision() {
    const d = S.decisions.find((x) => x.id === routeArg);
    if (!d) return [h('h1', {}, 'Решение'), empty('В этом проекте такого решения нет.')];
    const el = decisionCard(d, d.status === 'candidate' ? 'classify' : d.status === 'awaiting' ? 'await' : d.status === 'resolved' && d.needsReview && !d.reviewed ? 'review' : 'history');
    if (el.tagName === 'DETAILS') el.open = true;
    return [h('h1', {}, 'Решение'), el];
  },
  task() {
    const t = task(routeArg);
    if (!t) return [h('h1', {}, 'Задача'), empty('В этом проекте такой задачи нет.')];
    return [t.goal ? h('a', { href: `#goal/${t.goal}` }, '← К цели') : null, h('h1', {}, 'Задача'), taskNode(t)];
  },
  thread() {
    const ms = S.messages.filter((m) => m.threadId === routeArg).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return [h('h1', {}, 'Переписка'), ms.length ? ms.map((m) => h('div', { class: 'card' }, msgHead(m), h('div', { class: `quote ${m.direction === 'in' ? 'in' : ''}` }, m.finalText || m.draftText))) : empty('В этом проекте такой переписки нет.')];
  },
};

// ------------------------------------------------------------------ goals
const STATE = { not_started: ['○', 'не начата'], in_progress: ['▶', 'в работе'], check: ['🔎', 'ждёт проверки'], accepted: ['✓', 'принята'], paused: ['⏸', 'на паузе'], blocked: ['⛔', 'заблокирована'] };
const BLOCKER = { decision: ['🧭', 'решение ждёт тебя'], approval: ['✉️', 'сообщение ждёт одобрения'], reply: ['⏳', 'ждём ответа'], blocked: ['🚧', 'заблокировано'], gap: ['🧰', 'нечем сделать'], external: ['👥', 'чужая работа'] };
const dueText = (d) => new Date(`${d}T00:00`).toLocaleDateString('ru', { day: 'numeric', month: 'long', year: 'numeric' });

function goalCard(g) {
  const c = g.counts || { accepted: 0, total: 0, blockers: 0, owner: 0 };
  return h('a', { class: `card goal-card ${c.owner ? 'attn' : ''}`, href: `#goal/${g.id}` }, h('h3', {}, '🎯 ', g.title),
    g.doneCriterion ? h('div', { class: 'small pre' }, g.doneCriterion) : null, g.dueDate ? h('div', { class: 'small muted' }, `срок: ${dueText(g.dueDate)}`) : null,
    h('div', { class: 'bar' }, h('div', { style: `width:${c.total ? Math.round((c.accepted / c.total) * 100) : 0}%` })),
    h('div', { class: 'small', style: 'margin-top:6px' }, `принято ${c.accepted} из ${c.total} · блокеров ${c.blockers} · из них ждут тебя `, h('b', { class: c.owner ? 'bad' : '' }, c.owner)));
}

function goalStatus(g) {
  return h('label', { class: 'inline' }, 'Статус:', h('select', { onchange: (e) => act('PATCH', `/goals/${g.id}`, { status: e.target.value }, 'Изменено') }, [['active', 'в работе'], ['achieved', 'достигнута'], ['dropped', 'снята']].map(([v, t]) => h('option', { value: v, selected: g.status === v }, t))));
}

function goalForm() {
  const f = { title: watch(h('input', { type: 'text', class: 'wide', placeholder: 'Что должно получиться' })), crit: watch(h('textarea', { placeholder: 'Критерий готовности: как понять, что цель достигнута' })), due: watch(h('input', { type: 'date' })) };
  return h('details', {}, h('summary', {}, 'Новая цель'), h('div', { class: 'card' }, field('Цель', f.title), field('Критерий готовности', f.crit), field('Срок', f.due),
    h('p', { class: 'muted small', style: 'margin-top:8px' }, 'ПМ привяжет к цели её задачи и разложит их по трекам. С первой активной целью у ПМ появляется расписание «Виджеты целей».'),
    h('div', { class: 'row', style: 'margin-top:10px' }, h('button', { class: 'primary', onclick: () => act('POST', '/goals', { projectId: S.projectId, title: f.title.value, doneCriterion: f.crit.value, dueDate: f.due.value || null }, 'Цель заведена') }, 'Завести цель'))));
}

function widgetItem(x) {
  if (x.kind === 'task') return taskLine(x);
  if (x.kind === 'blocker') return blockerBox(x);
  const key = x.items[0].taskId; const open = openRuns.has(key);
  return [h('button', { class: 'gw-line gw-accepted gw-run', title: open ? 'Свернуть' : x.items.map((t) => t.title).join('\n'), onclick: () => { if (open) openRuns.delete(key); else openRuns.add(key); render(); } }, h('span', { class: 'gw-icon' }, '✓'), h('span', { class: 'gw-label' }, open ? `${x.count} принято, свернуть` : `${x.count}`)), open ? x.items.map(taskLine) : null];
}

/** One short line per task. Its full title and description: on hover on a desktop, on the first tap on a phone. */
function taskLine(t) {
  const [icon, name] = STATE[t.state];
  const info = [t.title, `${name}${t.assignee ? ` · ${t.assignee}` : ''}`, t.paused ? `Пауза: ${t.paused}` : '', t.description].filter(Boolean).join('\n');
  const open = openLines.has(t.taskId);
  const line = h('a', { class: `gw-line gw-${t.state}`, href: t.href, title: info, onclick: (e) => { if (!open && matchMedia('(hover: none)').matches) { e.preventDefault(); openLines.add(t.taskId); render(); } } },
    h('span', { class: 'gw-icon', title: name }, icon), h('span', { class: 'gw-label' }, t.label));
  if (!open) return line;
  return h('div', {}, line, h('div', { class: 'gw-pop small' }, h('div', { class: 'pre' }, info), h('div', { class: 'row', style: 'margin-top:4px' }, h('a', { href: t.href }, 'Открыть задачу'), h('button', { class: 'link', onclick: () => { openLines.delete(t.taskId); render(); } }, 'Скрыть'))));
}

/** What holds the work, with what the owner can do about it right here. */
function blockerBox(b) {
  const [emoji, kind] = BLOCKER[b.type];
  const body = [];
  if (b.type === 'decision') body.push(h('div', {}, b.label), b.note ? h('div', { class: 'small muted' }, b.note) : null, h('a', { href: b.href }, 'Открыть решение →'));
  if (b.type === 'approval') {
    const text = watch(h('textarea', { value: b.text }));
    const edit = h('div', { hidden: true }, text, h('button', { class: 'primary', onclick: () => act('POST', `/messages/${b.messageId}/approve`, { text: text.value }, 'Отправлено') }, 'Отправить с правкой'));
    body.push(h('div', {}, `→ ${b.to}`), h('div', { class: 'quote' }, b.text),
      h('div', { class: 'row' }, h('button', { class: 'primary', onclick: () => act('POST', `/messages/${b.messageId}/approve`, {}, 'Отправлено') }, 'Одобрить'), h('button', { onclick: () => { edit.hidden = !edit.hidden; } }, 'Править'),
        h('button', { class: 'danger', onclick: () => { const r = prompt('Почему отклоняешь? Агент получит причину'); if (r && r.trim()) act('POST', `/messages/${b.messageId}/reject`, { reason: r.trim() }, 'Отклонено'); } }, 'Отклонить')), edit);
  }
  if (b.type === 'reply') {
    body.push(h('div', {}, h('b', {}, b.who), `, с ${date(b.since)}`), b.text ? h('div', { class: 'quote' }, b.text) : null, b.href ? h('a', { href: b.href }, 'Переписка →') : null);
    // only the console's own stand-in channel can be answered from here; a real person answers in their channel
    if (b.canReply) { const t = watch(h('textarea', { placeholder: `Ответ от имени: ${b.who}` })); body.push(t, h('button', { class: 'primary', onclick: () => { if (t.value.trim()) act('POST', '/sim/reply', { messageId: b.messageId, text: t.value }, 'Ответ доставлен'); } }, 'Ответить')); }
  }
  if (b.type === 'blocked') body.push(h('div', {}, b.note || 'причина не указана'));
  if (b.type === 'gap') body.push(h('div', {}, b.label), h('div', { class: 'small' }, `Не хватает: ${b.needed}`), h('button', { onclick: () => { const n = prompt('Что добавлено? Агенты это прочитают (можно пусто)'); if (n !== null) act('POST', `/gaps/${b.gapId}/close`, { note: n.trim() || undefined }, 'Закрыто'); } }, 'Добавил, закрыть'));
  if (b.type === 'external') body.push(h('div', { class: 'gw-ext' }, h('b', {}, b.who), ': ', b.label), b.note ? h('div', { class: 'small muted' }, b.note) : null);
  return h('div', { class: `gw-blk gw-b-${b.type}${b.owner ? ' gw-owner' : ''}${b.done ? ' gw-done' : ''}` },
    h('div', { class: 'gw-blk-head' }, h('span', { 'aria-hidden': 'true' }, emoji), ` ${b.type === 'external' && b.done ? 'сделано' : b.type === 'decision' && !b.owner ? 'ждёт решения' : kind}`, b.owner ? h('span', { class: 'chip bad' }, 'ждёт тебя') : null), body);
}

// ------------------------------------------------------------------ cards
function msgHead(m) {
  const who = m.kind === 'read' ? (m.direction === 'in' ? `Slack → ${agent(m.agentId)?.alias ?? ''}` : `${agent(m.agentId)?.alias} → Slack`) : m.direction === 'in' ? `${persona(m.personaId)?.name} → ${agent(m.agentId)?.alias ?? ''}` : m.action?.type === 'thread_reply' ? `${agent(m.agentId)?.alias} → тред в канале ${m.action.conversation}` : m.action?.type === 'review_mark' || m.action?.type === 'review_request' ? `${agent(m.agentId)?.alias} → канал ревью` : m.action ? `${agent(m.agentId)?.alias} → трекер ${m.action.key}` : `${agent(m.agentId)?.alias} → ${persona(m.personaId)?.name}`;
  return h('div', { class: 'row', style: 'margin-bottom:6px' }, h('b', {}, who), h('span', { class: 'chip' }, KIND_RU[m.kind]), h('span', { class: `chip ${m.status === 'sent' || m.status === 'received' ? 'ok' : m.status === 'blocked' || m.status === 'rejected' ? 'bad' : 'warn'}` }, MSG_RU[m.status]), m.edited ? h('span', { class: 'chip acc' }, 'с твоими правками') : null, m.decisionId ? h('span', { class: 'chip' }, 'по решению') : null, h('span', { class: 'muted small' }, date(m.sentAt || m.createdAt)));
}

function approvalCard(m) {
  const text = watch(h('textarea', { value: m.draftText }));
  const scope = h('select', {}, h('option', { value: '' }, 'не сохранять урок'), m.personaId ? h('option', { value: 'persona' }, `урок для адресата: ${persona(m.personaId)?.name}`) : null, h('option', { value: 'role' }, `урок для роли: ${role(agent(m.agentId)?.roleId)?.title}`), h('option', { value: 'all' }, 'урок для всех сообщений'));
  const lesson = watch(h('input', { type: 'text', class: 'wide', placeholder: 'Правило словами (необязательно): что агент должен делать иначе' }));
  const reason = watch(h('input', { type: 'text', class: 'wide', placeholder: 'Причина отклонения' }));
  text.addEventListener('input', () => { if (!scope.value && m.personaId) scope.value = 'persona'; });
  const prefix = `[${agent(m.agentId)?.alias} · ${role(agent(m.agentId)?.roleId)?.title}] `;
  return h('div', { class: 'card attn' }, msgHead(m), h('div', { class: 'small muted' }, `Уйдёт от твоего имени с префиксом: ${prefix}`), text,
    h('div', { class: 'row', style: 'margin-top:8px' }, scope, h('div', { class: 'grow' }, lesson)),
    h('div', { class: 'row', style: 'margin-top:8px' }, h('button', { class: 'primary', onclick: () => act('POST', `/messages/${m.id}/approve`, { text: text.value, lesson: scope.value ? { scope: scope.value, text: lesson.value || undefined } : undefined }, 'Отправлено') }, 'Одобрить и отправить'),
      h('div', { class: 'grow' }, reason), h('button', { class: 'danger', onclick: () => { if (!reason.value.trim()) return toast('Напиши причину: агент её получит', true); act('POST', `/messages/${m.id}/reject`, { reason: reason.value, lessonScope: scope.value || undefined }, 'Отклонено'); } }, 'Отклонить')));
}

function decisionCard(d, mode) {
  const a = agent(d.agentId); const t = d.taskId ? task(d.taskId) : null;
  const head = h('div', { class: 'row top' }, h('div', { class: 'grow' }, h('h3', {}, d.title), h('div', { class: 'small muted' }, `${agentName(d.agentId)}${t ? ` · задача «${t.title}»` : ''} · ${date(d.createdAt)}`)),
    h('span', { class: 'chip' }, S.classes[d.klass]), h('span', { class: `chip ${d.reversible ? '' : 'bad'}` }, d.reversible ? 'обратимое' : 'необратимое'), d.bySubstitute ? h('span', { class: 'chip warn' }, 'решила ИИ-подмена') : null, d.classifiedBy === 'autonomy' ? h('span', { class: 'chip acc' }, 'автономно') : null);
  const options = h('div', { class: 'options' }, d.options.map((o) => h('div', { class: `option ${d.chosen === o.key ? 'chosen' : d.recommendation === o.key && !d.chosen ? 'rec' : ''}` }, h('b', {}, o.key), o.label, d.recommendation === o.key ? h('span', { class: 'chip acc', style: 'margin-left:8px' }, 'рекомендация агента') : null, d.chosen === o.key ? h('span', { class: 'chip ok', style: 'margin-left:8px' }, 'выбрано') : null, o.consequences ? h('div', { class: 'small muted' }, o.consequences) : null)));
  const self = h('div', { class: 'small' }, h('b', {}, 'Самооценка агента: '), `важность ${IMPORTANCE_RU[d.importance]}, уверенность ${pct(d.confidence)}. Считает решение ${d.proposedPivotal ? 'разворотным' : 'рядовым'}, решать должен: ${deciderName(d, d.proposedDecider)}.`);
  const body = [head, d.context ? h('p', { class: 'pre', style: 'margin-top:8px' }, d.context) : null, options, d.rationale ? h('p', { class: 'small' }, h('b', {}, 'Обоснование: '), d.rationale) : null, self];

  if (mode === 'history') {
    return h('details', { class: 'card' }, h('summary', {}, `${d.title} → ${d.status === 'cancelled' ? 'отменено' : optionLabel(d, d.chosen)}`, h('span', { class: 'muted small' }, ` · решил ${d.resolvedBy === 'owner' ? 'владелец' : d.resolvedBy?.startsWith('persona:') ? persona(d.resolvedBy.slice(8))?.name : d.resolvedBy?.startsWith('agent:') ? agent(d.resolvedBy.slice(6))?.alias : '—'}`)),
      ...body, d.chosenComment ? h('p', { class: 'small' }, h('b', {}, 'Комментарий: '), d.chosenComment) : null, reinforcementLine(d), d.status === 'resolved' ? overrideForm(d, 'Изменить решение') : null);
  }
  if (mode === 'review') {
    // agreeing and handing the whole class over: what the agent's role decides of this class here, it decides without review from now on
    const who = agent(d.agentId); const r = who ? role(who.roleId) : null;
    // the role may already decide this class alone here: then this one came as a random sample, and there is nothing to hand over
    const level = r ? ((S.projectAutonomy || []).find((x) => x.roleId === r.id && x.klass === d.klass)?.level ?? (S.autonomyLevels || []).find((x) => x.roleId === r.id && x.klass === d.klass)?.level ?? 1) : 1;
    const sample = d.classifiedBy === 'autonomy' && level >= 3 && who ? h('span', { class: 'muted small' }, `Выборочная проверка: ${who.alias} уже решает «${S.classes[d.klass]}» без тебя, на проверку приходит примерно каждое пятое такое решение.`) : null;
    const handOver = d.classifiedBy === 'autonomy' && d.reversible && r && level < 3 ? h('button', {
      title: `Ступень 3 для роли «${r.title}» и класса «${S.classes[d.klass]}» в этом проекте: решает сам, тебе приходит только случайная выборка. Вернуть можно на странице «Автономия». Необратимые решения по-прежнему идут к тебе.`,
      onclick: async () => { if (!confirm(`Дальше решения класса «${S.classes[d.klass]}» роль «${r.title}» (${who.alias}) принимает без твоей проверки. Согласен?`)) return; await api('POST', `/decisions/${d.id}/review`, { ok: true }); await act('POST', '/autonomy', { roleId: r.id, klass: d.klass, level: 3, projectId: S.projectId }, `«${S.classes[d.klass]}»: ${who.alias} решает без проверки`); },
    }, `Согласен, дальше «${S.classes[d.klass]}» ${who.alias} решает без проверки`) : null;
    // folded to its title: most of these the owner does not read; opened, it stays open across reloads of the state
    const el = h('details', { class: 'card attn', open: reviewOpen.has(d.id) }, h('summary', { style: 'cursor:pointer' }, h('b', {}, d.title), ` → ${optionLabel(d, d.chosen)}`, h('span', { class: 'muted small' }, ` · ${agentName(d.agentId)} · ${date(d.createdAt)}`)), ...body, h('div', { class: 'row', style: 'margin-top:10px' }, h('button', { class: 'primary', onclick: () => act('POST', `/decisions/${d.id}/review`, { ok: true }, 'Отмечено') }, 'Согласен'), handOver, h('span', { class: 'muted small' }, 'или измени:')), sample, overrideForm(d, 'Изменить решение'));
    el.addEventListener('toggle', () => { if (el.open) reviewOpen.add(d.id); else reviewOpen.delete(d.id); });
    return el;
  }
  if (mode === 'await') {
    const mine = d.decider?.kind === 'owner';
    return h('div', { class: `card ${mine ? 'attn' : ''}` }, ...body, h('p', { style: 'margin-top:8px' }, h('b', {}, 'Решает: '), deciderName(d, d.decider), d.pivotal ? h('span', { class: 'chip warn', style: 'margin-left:8px' }, 'разворотное') : null), overrideForm(d, mine ? 'Принять решение' : 'Решить самому, не дожидаясь'));
  }
  // classify
  const pivotal = h('input', { type: 'checkbox', checked: d.proposedPivotal });
  const who = h('select', {}, h('option', { value: 'self' }, `сам ${a?.alias}`), S.agents.filter((x) => x.id !== d.agentId && role(x.roleId).canDecide.includes(d.klass)).map((x) => h('option', { value: `agent:${x.id}` }, agentName(x.id))), S.personas.filter((p) => !p.isOwner).map((p) => h('option', { value: `persona:${p.id}` }, `${p.name}${p.title ? ` (${p.title})` : ''}`)), h('option', { value: 'owner' }, 'я сам'));
  who.value = d.proposedDecider.kind === 'self' || d.proposedDecider.kind === 'owner' ? d.proposedDecider.kind : `${d.proposedDecider.kind}:${d.proposedDecider.id}`;
  if (!who.value) who.value = 'owner';
  const klass = h('select', {}, Object.entries(S.classes).map(([k, v]) => h('option', { value: k, selected: k === d.klass }, v)));
  const chosen = h('select', {}, d.options.map((o) => h('option', { value: o.key, selected: o.key === d.recommendation }, `${o.key}: ${o.label}`)));
  const comment = watch(h('input', { type: 'text', class: 'wide', placeholder: 'Комментарий к решению (агент его получит)' }));
  const note = watch(h('input', { type: 'text', class: 'wide', placeholder: 'Заметка о самооценке агента (необязательно)' }));
  const mineBox = h('div', {}, field('Твой выбор', chosen), comment);
  const sync = () => { mineBox.hidden = who.value !== 'owner'; };
  who.addEventListener('change', () => { dirty = true; sync(); }); sync();
  const parse = () => { const v = who.value; return v.includes(':') ? { kind: v.split(':')[0], id: v.split(':')[1] } : { kind: v }; };
  const send = (asProposed) => act('POST', `/decisions/${d.id}/classify`, asProposed ? { pivotal: d.proposedPivotal, decider: d.proposedDecider } : { pivotal: pivotal.checked, decider: parse(), klass: klass.value, note: note.value || undefined, chosen: who.value === 'owner' ? chosen.value : undefined, comment: who.value === 'owner' ? comment.value || undefined : undefined }, 'Классифицировано');
  return h('div', { class: 'card attn' }, ...body,
    d.precedents?.length ? h('p', { class: 'small' }, h('b', {}, 'Похожие решения раньше: '), d.precedents.map((p) => `«${p.title}» → ${p.label}`).join('; ')) : null,
    h('div', { class: 'row', style: 'margin-top:10px' }, d.proposedDecider.kind !== 'owner' ? h('button', { class: 'primary', onclick: () => send(true) }, 'Согласен с оценкой агента') : null, h('span', { class: 'muted small' }, d.proposedDecider.kind !== 'owner' ? 'или поправь:' : 'Агент считает, что решать тебе:')),
    h('div', { class: 'row', style: 'margin-top:8px' }, h('label', { class: 'inline' }, pivotal, 'разворотное'), 'Решает:', who, 'Класс:', klass),
    mineBox, note, h('div', { class: 'row', style: 'margin-top:8px' }, h('button', { onclick: () => send(false) }, 'Классифицировать так'), h('button', { class: 'danger', onclick: () => act('POST', `/decisions/${d.id}/cancel`, { reason: 'владелец снял вопрос' }, 'Снято') }, 'Снять вопрос')));
}

function overrideForm(d, title) {
  const chosen = h('select', {}, d.options.map((o) => h('option', { value: o.key, selected: o.key === (d.chosen || d.recommendation) }, `${o.key}: ${o.label}`)));
  const comment = watch(h('input', { type: 'text', class: 'wide', placeholder: 'Комментарий (агент его получит)' }));
  return h('div', { class: 'row', style: 'margin-top:8px' }, chosen, h('div', { class: 'grow' }, comment), h('button', { onclick: () => act('POST', `/decisions/${d.id}/override`, { chosen: chosen.value, comment: comment.value || undefined }, 'Решение записано') }, title));
}

function reinforcementLine(d) {
  const r = d.reinforcement || {}; const bits = [];
  if (r.pivotalMatch != null) bits.push(r.pivotalMatch && r.deciderMatch && r.classMatch ? 'самооценка совпала с твоей' : 'самооценка не совпала с твоей');
  if (r.recommendationMatch != null) bits.push(r.recommendationMatch ? 'рекомендация принята' : 'выбрано не то, что рекомендовал агент');
  if (r.overridden) bits.push('ты изменил решение');
  if (r.ownerNote) bits.push(`заметка: ${r.ownerNote}`);
  return bits.length ? h('p', { class: 'small muted' }, `Подкрепление: ${bits.join('; ')}.`) : null;
}

function taskNode(t) {
  const kids = S.tasks.filter((x) => x.parentId === t.id);
  const status = h('select', { onchange: (e) => { const v = e.target.value; const note = v === 'obsolete' ? prompt('Почему задача неактуальна?') : undefined; if (v === 'obsolete' && !note) return render(); act('PATCH', `/tasks/${t.id}`, { status: v, note: note || undefined }); } }, Object.entries(STATUS_RU).map(([k, v]) => h('option', { value: k, selected: k === t.status }, v)));
  const assignee = h('select', { onchange: (e) => e.target.value && act('PATCH', `/tasks/${t.id}`, { assigneeId: e.target.value }) }, h('option', { value: '' }, t.takenOver ? 'у владельца' : 'не назначена'), S.agents.map((a) => h('option', { value: a.id, selected: a.id === t.assigneeId }, a.alias)));
  const cps = S.checkpoints.filter((c) => c.taskId === t.id && (c.status === 'open' || c.status === 'proposed'));
  // the goal: the task's own, or the parent's it inherits; the owner's pause, with its reason
  const goals = (S.goals || []).filter((g) => g.status !== 'dropped' || g.id === t.goalId); const goalOf = (id) => (S.goals || []).find((g) => g.id === id);
  const inherited = !t.goalId && t.goal ? goalOf(t.goal) : null;
  const goalSel = goals.length ? h('select', { title: 'Цель, к которой ведёт задача', onchange: (e) => act('PATCH', `/tasks/${t.id}`, { goalId: e.target.value || null }, 'Изменено') }, h('option', { value: '' }, inherited ? `цель родителя: ${inherited.title}` : 'без цели'), goals.map((g) => h('option', { value: g.id, selected: g.id === t.goalId }, `🎯 ${g.title}`))) : null;
  const pause = t.pausedReason ? h('button', { onclick: () => act('PATCH', `/tasks/${t.id}`, { pausedReason: null }, 'Пауза снята') }, 'Снять паузу')
    : h('button', { title: 'Твоя пауза: задачу не запускают и о ней не напоминают, пока ты её не снимешь', onclick: () => { const r = prompt('Причина паузы (агенты её увидят)'); if (r && r.trim()) act('PATCH', `/tasks/${t.id}`, { pausedReason: r.trim() }, 'Задача на паузе'); } }, 'Пауза');
  return [h('div', { class: 'card' }, h('div', { class: 'row top' }, h('div', { class: 'grow' }, h('b', {}, t.title), ' ', h('span', { class: `chip ${STATUS_CHIP[t.status] || ''}` }, STATUS_RU[t.status]), t.status === 'open' && !t.ready ? h('span', { class: 'chip', style: 'margin-left:4px' }, 'ждёт зависимости') : null,
      t.externalKey ? h('span', { class: 'chip acc', style: 'margin-left:4px' }, t.externalKey) : null, t.takenOver ? h('span', { class: 'chip warn', style: 'margin-left:4px' }, 'забрал владелец') : null, t.staleBase ? h('span', { class: 'chip bad', style: 'margin-left:4px' }, 'базовая ветка изменилась') : null, t.merged ? h('span', { class: 'chip ok', style: 'margin-left:4px' }, 'слита') : null,
      t.pausedReason ? h('span', { class: 'chip warn', style: 'margin-left:4px' }, `⏸ пауза: ${t.pausedReason}`) : null, t.goal && goalOf(t.goal) ? h('a', { class: 'chip acc', style: 'margin-left:4px;text-decoration:none', href: `#goal/${t.goal}` }, `🎯 ${goalOf(t.goal).title}`) : null),
      status, assignee, goalSel, pause, (t.executorRef || t.prUrl) && !t.merged && (t.status === 'verify' || t.status === 'done') ? h('button', { onclick: () => act('POST', `/tasks/${t.id}/land`, {}, 'Слито') }, 'Слить') : null,
      !t.takenOver ? h('button', { onclick: () => act('PATCH', `/tasks/${t.id}`, { takeOver: true }, 'Задача у тебя') }, 'Забрать себе') : null),
    t.description ? h('details', {}, h('summary', {}, 'Описание'), h('div', { class: 'pre' }, t.description)) : null,
    h('div', { class: 'small muted', style: 'margin-top:6px' }, [
      t.dependsOn.length ? `Зависит от: ${t.dependsOn.map((id) => task(id)?.title ?? id).join(', ')}` : null,
      t.intake ? `Входной контроль: ${t.intake.ready ? 'пройден' : `пробелов ${t.intake.gaps.length}`}${t.intake.gaps.length ? ` (${t.intake.gaps.map((g) => `${g.what}: ${g.resolution === 'self' ? 'сам' : 'нужен человек'}`).join('; ')})` : ''}` : null,
      t.executorRef ? `Исполнитель: ${t.executorRef}, ${t.executorStatus}${t.branch ? `, ветка ${t.branch}` : ''}` : null,
      t.baseTaskId ? `Начата от ветки задачи: ${task(t.baseTaskId)?.title ?? t.baseTaskId}` : null, cps.length ? `Чекпоинт у техлида: ${cps.map((c) => c.title).join(', ')}` : null, t.obsoleteReason ? `Неактуальна: ${t.obsoleteReason}` : null,
    ].filter(Boolean).map((line) => h('div', {}, line)), t.prUrl ? h('div', {}, h('a', { href: t.prUrl, target: '_blank' }, t.prUrl)) : null)),
  kids.length ? h('div', { class: 'tree' }, kids.map(taskNode)) : null];
}

function projectRepos(p) {
  const save = (repos, ok) => act('PATCH', `/projects/${p.id}`, { repos: repos.map((r) => ({ name: r.name, path: r.path, baseBranch: r.baseBranch || null })) }, ok);
  const f = { name: watch(h('input', { type: 'text', placeholder: 'например, aya' })), path: watch(h('input', { type: 'text', class: 'wide', placeholder: '/путь/к/локальному/клону' })), branch: watch(h('input', { type: 'text', placeholder: 'пусто: основная ветка' })) };
  return h('div', { class: 'card' }, h('p', { class: 'muted small' }, 'Команда делает себе клон каждого репозитория, и каждый агент получает свою рабочую копию. Когда репозиториев несколько, задача в коде относится к одному из них, по имени.'),
    p.repos.length ? h('table', {}, h('tr', {}, h('th', {}, 'Имя'), h('th', {}, 'Локальный клон'), h('th', {}, 'Ветка проекта'), h('th', {}, '')),
      p.repos.map((r) => h('tr', {}, h('td', {}, h('b', {}, r.name)), h('td', { class: 'small' }, r.path), h('td', {}, r.baseBranch || 'основная'),
        h('td', {}, h('button', { onclick: () => confirm(`Отвязать репозиторий «${r.name}» от проекта? Сам репозиторий и рабочие копии агентов останутся на диске.`) && save(p.repos.filter((x) => x.name !== r.name), 'Отвязан') }, 'Отвязать'))))) : empty('Репозиториев нет: агенты работают без кода.'),
    h('details', {}, h('summary', {}, 'Добавить репозиторий'), h('div', { class: 'row' }, field('Имя', f.name), h('div', { class: 'grow' }, field('Локальный клон', f.path)), field('Ветка проекта', f.branch)),
      h('button', { class: 'primary', style: 'margin-top:8px', onclick: () => save([...p.repos, { name: f.name.value.trim(), path: f.path.value.trim(), baseBranch: f.branch.value.trim() }], 'Репозиторий добавлен') }, 'Добавить')));
}

function integrationBranches(p) {
  const names = watch(h('input', { type: 'text', class: 'wide', value: p.integrationBranches || '', placeholder: 'имена веток через запятую, например feature/big-thing' }));
  return h('div', { class: 'card' }, h('p', { class: 'muted small' }, 'Ветки, где работа собирается и проверяется потом целиком. Если слияние делегировано техлиду, в них он сливает сам, без одобрения ревьюера и приёмки. В остальные ветки — только принятые задачи.'),
    h('div', { class: 'row' }, h('div', { class: 'grow' }, names), h('button', { onclick: () => act('PATCH', `/projects/${p.id}`, { integrationBranches: names.value.trim() || null }, 'Сохранено') }, 'Сохранить')));
}

function writeChannels(p) {
  const ids = watch(h('input', { type: 'text', class: 'wide', value: p.writeChannels || '', placeholder: 'идентификаторы каналов через запятую, например C0BE6GMPWDN' }));
  return h('div', { class: 'card' }, h('p', { class: 'muted small' }, 'Каналы Slack, где команда может отвечать в тредах от твоего имени. Каждый ответ ждёт твоего одобрения на странице «Сообщения». Новых тем в канале команда не заводит. Пусто: в каналы она не пишет вообще.'),
    h('div', { class: 'row' }, h('div', { class: 'grow' }, ids), h('button', { onclick: () => act('PATCH', `/projects/${p.id}`, { writeChannels: ids.value.trim() || null }, 'Сохранено') }, 'Сохранить')));
}

function reviewChannel(p) {
  const id = watch(h('input', { type: 'text', value: p.reviewChannel || '', placeholder: 'например, C0AR331R3ED' }));
  const who = watch(h('input', { type: 'text', class: 'wide', value: p.reviewers || '', placeholder: 'идентификаторы Slack через запятую, например U06M8H9RECQ' }));
  const on = !!p.announceSince;
  return h('div', { class: 'card' }, h('p', { class: 'muted small' }, 'Канал Slack, где команда объявляет PR на ревью. Нужен идентификатор канала, а не название. Что это твой PR и что ты сделал ревью, aya читает на GitHub сама; тексты шаблонные.'),
    h('div', { class: 'row' }, field('Канал', id), h('div', { class: 'grow' }, field('Кого звать на ревью твоих PR', who)),
      h('button', { onclick: () => act('PATCH', `/projects/${p.id}`, { reviewChannel: id.value.trim() || null, reviewers: who.value.trim() || null }, 'Сохранено') }, 'Сохранить')),
    h('ul', { class: 'small', style: 'margin:10px 0 0;padding-left:18px' },
      h('li', {}, 'Твои ревью: когда ты проверил открытый PR, техлид ставит на его сообщение ✅ или 💬 и строку в тред.'),
      h('li', {}, on ? `Твои PR: объявляются в канале, если созданы после ${new Date(p.announceSince).toLocaleString('ru')}. ` : 'Твои PR в канале не объявляются. ',
        h('button', { onclick: () => act('PATCH', `/projects/${p.id}`, { announceSince: on ? null : new Date().toISOString() }, on ? 'Выключено' : 'Включено с этого момента') }, on ? 'Выключить' : 'Включить с этого момента'))));
}

function projectMemory(p) {
  const memory = watch(h('textarea', { value: p.memory, placeholder: 'Память проекта пуста' }));
  return h('div', { class: 'card' }, h('p', { class: 'muted small' }, 'Общие заметки команды: их видит каждый агент в начале каждого хода. Агенты дополняют их сами, ты можешь править.'), memory,
    h('button', { style: 'margin-top:6px', onclick: () => act('PATCH', `/projects/${p.id}`, { memory: memory.value }, 'Память сохранена') }, 'Сохранить'));
}

function globalMemory() {
  const memory = watch(h('textarea', { value: S.globalMemory, placeholder: 'Общая память пуста' }));
  return h('div', { class: 'card' }, h('p', { class: 'muted small' }, 'Твои правила для всех проектов и всех ролей. Их видит каждый агент в начале каждого хода. Пишешь их только ты.'), memory,
    h('button', { style: 'margin-top:6px', onclick: () => act('PUT', '/memory', { memory: memory.value }, 'Память сохранена') }, 'Сохранить'));
}

function secretsCard() {
  const box = h('div', {}, h('p', { class: 'muted small' }, 'Загружаю…'));
  const name = watch(h('input', { type: 'text', placeholder: 'ИМЯ_КЛЮЧА' })); const value = watch(h('input', { type: 'password', class: 'wide', placeholder: 'значение', autocomplete: 'off' }));
  const load = () => api('GET', '/secrets').then((r) => box.replaceChildren(r.names.length ? h('div', { class: 'row' }, r.names.map((n) => h('span', { class: 'chip' }, n, ' ', h('a', { href: '#', onclick: (e) => { e.preventDefault(); if (confirm(`Удалить ключ ${n}?`)) act('DELETE', `/secrets/${encodeURIComponent(n)}`, undefined, 'Удалён').then(load); } }, '×')))) : h('p', { class: 'muted small' }, 'Ключей пока нет.'))).catch((e) => box.replaceChildren(h('p', { class: 'muted small' }, String(e.message || e))));
  load();
  return h('div', { class: 'card' }, h('p', { class: 'muted small' }, 'Токены ботов и секреты внешних инструментов. Значение после сохранения не показывается никому, агенты видят только имена. В проекте и роли ключ указывается по имени, в настройках сервера — как ${ИМЯ}.'), box,
    h('div', { class: 'row', style: 'margin-top:8px' }, name, h('div', { class: 'grow' }, value),
      h('button', { class: 'primary', onclick: () => name.value.trim() && value.value && act('PUT', `/secrets/${encodeURIComponent(name.value.trim())}`, { value: value.value }, 'Ключ сохранён').then(() => { value.value = ''; load(); }) }, 'Сохранить')));
}

function projectPrivacy(p) {
  const isolated = h('input', { type: 'checkbox', checked: !!p.isolated });
  const tokenEnv = watch(h('input', { type: 'text', value: p.telegram?.tokenEnv || '', placeholder: 'имя ключа с токеном, например OWN_BOT_TOKEN' }));
  const chatId = watch(h('input', { type: 'text', value: p.telegram?.chatId || '', placeholder: 'id чата, например 123456789' }));
  return h('div', { class: 'card' },
    h('label', { class: 'row' }, isolated, h('span', {}, 'Изолированный проект'), h('button', { onclick: () => act('PATCH', `/projects/${p.id}`, { isolated: isolated.checked }, 'Сохранено') }, 'Сохранить')),
    h('p', { class: 'muted small' }, 'Что выучено из твоих замечаний здесь, остаётся правилом этого проекта и не уходит другим командам. Агенты проекта не читают правила, выученные в других проектах; твою общую память читают.'),
    h('p', { class: 'muted small', style: 'margin-top:10px' }, 'Свой Telegram-бот: что ты пишешь ему, получает старший агент проекта; новости проекта идут туда, а не в общий чат. Токен в базу проекта не пишется: сохрани его в «Ключах» (страница «Команда») и укажи здесь имя ключа.'),
    h('div', { class: 'row' }, h('div', { class: 'grow' }, tokenEnv), chatId,
      h('button', { onclick: () => act('PATCH', `/projects/${p.id}`, { telegram: tokenEnv.value.trim() && chatId.value.trim() ? { tokenEnv: tokenEnv.value.trim(), chatId: chatId.value.trim() } : null }, 'Сохранено') }, 'Сохранить')));
}

function roleForm() {
  const f = { name: watch(h('input', { type: 'text', placeholder: 'assistant' })), title: watch(h('input', { type: 'text', placeholder: 'Помощник' })),
    resp: watch(h('textarea', { placeholder: 'За что отвечает' })), prompt: watch(h('textarea', { placeholder: 'Текст роли: кто она и как работает', style: 'min-height:160px' })),
    tools: watch(h('input', { type: 'text', class: 'wide', placeholder: 'инструменты команды через запятую; пусто — общий набор' })),
    mcp: watch(h('textarea', { placeholder: '[{"name": "mail", "command": "…", "args": [], "env": {"TOKEN": "${MAIL_TOKEN}"}, "tools": ["search"]}]' })) };
  const send = () => {
    let mcp = [];
    try { mcp = f.mcp.value.trim() ? JSON.parse(f.mcp.value) : []; } catch { toast('Внешние инструменты: это не JSON'); return; }
    act('POST', '/roles', { name: f.name.value.trim(), title: f.title.value.trim(), responsibilities: f.resp.value, prompt: f.prompt.value, tools: f.tools.value.split(',').map((x) => x.trim()).filter(Boolean), mcp }, 'Роль добавлена');
  };
  return h('div', { class: 'card' }, h('div', { class: 'row' }, field('Имя (латиницей)', f.name), field('Название', f.title)), field('Обязанности', f.resp), field('Текст роли', f.prompt), field('Инструменты команды', f.tools),
    field('Внешние инструменты (MCP)', f.mcp), h('p', { class: 'muted small' }, 'Сервер получает только PATH, HOME и свои переменные; ${ИМЯ} берётся из окружения сервиса. Роли доступны только перечисленные инструменты сервера.'),
    h('button', { class: 'primary', style: 'margin-top:8px', onclick: send }, 'Добавить роль'));
}

function roleCard(r) {
  const memory = watch(h('textarea', { value: r.memory, placeholder: 'Память роли пуста' }));
  const prompt = watch(h('textarea', { value: r.promptText, style: 'min-height:260px' }));
  return h('div', { class: 'card' }, h('div', { class: 'row' }, h('b', {}, r.title), r.customPrompt ? h('span', { class: 'chip warn' }, 'текст изменён тобой') : null),
    h('div', { class: 'small muted', style: 'margin-top:4px' }, r.responsibilities),
    r.mcp && r.mcp.length ? h('div', { class: 'small muted', style: 'margin-top:4px' }, `Внешние инструменты: ${r.mcp.map((m) => `${m.name} (${m.tools.join(', ')})`).join('; ')}`) : null,
    h('details', {}, h('summary', {}, 'Память роли'), h('p', { class: 'muted small' }, 'Что верно для этой роли в любом проекте: приёмы работы, твои правила для роли. Агенты дополняют её сами, ты можешь править.'), memory,
      h('button', { style: 'margin-top:6px', onclick: () => act('PATCH', `/roles/${r.id}`, { memory: memory.value }, 'Память сохранена') }, 'Сохранить')),
    h('details', {}, h('summary', {}, 'Текст роли'), h('p', { class: 'muted small' }, r.customPrompt ? 'Это твой текст. Встроенный текст роли обновляется вместе с aya, твой остаётся как есть.' : 'Это встроенный текст, он обновляется вместе с aya. Если сохранишь правку, роль останется на твоём тексте и обновления встроенного до неё не дойдут. Для отдельного правила удобнее память роли.'), prompt,
      h('div', { class: 'row', style: 'margin-top:6px' }, h('button', { onclick: () => prompt.value.trim() && act('PATCH', `/roles/${r.id}`, { prompt: prompt.value }, 'Текст роли сохранён') }, 'Сохранить'),
        r.customPrompt && r.builtin ? h('button', { onclick: () => confirm(`Вернуть роли «${r.title}» встроенный текст? Твой текст будет потерян.`) && act('PATCH', `/roles/${r.id}`, { resetPrompt: true }, 'Возвращён встроенный текст') }, 'Вернуть встроенный') : null)));
}

function knowledgeCard(k) {
  const r = k.roleId ? role(k.roleId) : null; const p = k.projectId ? S.projects.find((x) => x.id === k.projectId) : null;
  const reason = h('select', {}, h('option', { value: '' }, 'Причина отмены…'), Object.entries(S.revertReasons).map(([v, t]) => h('option', { value: v }, t)));
  return h('div', { class: 'card' }, h('div', { class: 'row top' }, h('div', { class: 'grow' }, k.text), h('span', { class: `chip ${k.scope === 'all' ? 'acc' : ''}` }, k.scope === 'all' ? 'для всех' : k.scope === 'project' ? `только проект «${p ? p.name : '—'}»` : `роль: ${r ? r.title : '—'}`)),
    h('div', { class: 'small muted', style: 'margin-top:4px' }, `${new Date(k.createdAt).toLocaleString('ru')}${p ? ` · из проекта «${p.name}»` : ''}${k.source === 'import' ? ' · перенесено из файла' : ''}${k.status === 'reverted' ? ` · отменено: ${S.revertReasons[k.revertReason] || k.revertReason || ''}` : ''}`),
    k.basis ? h('details', {}, h('summary', {}, 'На чём основано'), h('div', { class: 'pre small' }, k.basis)) : null,
    h('div', { class: 'row', style: 'margin-top:8px' }, k.status === 'active'
      ? [reason, h('button', { onclick: () => (reason.value ? act('POST', `/knowledge/${k.id}/revert`, { reason: reason.value }, 'Отменено') : toast('Выбери причину')) }, 'Отменить')]
      : h('button', { onclick: () => act('POST', `/knowledge/${k.id}/restore`, {}, 'Возвращено') }, 'Вернуть')));
}

/** How often or when a schedule runs, changed in place: minutes for an interval, the time of day for a daily one. */
function timing(s) {
  if (s.once) return null;
  const every = !!s.everyMinutes;
  const input = watch(h('input', every ? { type: 'number', min: s.minMinutes ? 1 : 5, step: 5, value: s.everyMinutes, style: 'width:5em', title: 'Как часто, в минутах' } : { type: 'time', value: s.at, title: 'Во сколько' }));
  const save = () => { const v = every ? Number(input.value) : input.value; if (!v || (every && v === s.everyMinutes) || (!every && v === s.at)) return; act('PATCH', `/schedules/${s.id}`, every ? { everyMinutes: v } : { at: v }, 'Расписание изменено'); };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
  return h('label', { class: 'inline' }, every ? 'каждые' : 'в', input, every ? 'мин' : null, h('button', { onclick: save }, 'Сохранить'));
}

function scheduleCard(s) {
  const a = S.agents.find((x) => x.id === s.agentId);
  return h('div', { class: 'card' }, h('div', { class: 'row' }, h('b', {}, s.title), h('span', { class: 'chip' }, a ? a.alias : s.agentId), h('span', { class: 'chip acc' }, s.when), !s.enabled ? h('span', { class: 'chip warn' }, 'остановлено') : null, h('span', { class: 'grow' }),
      h('span', { class: 'muted small' }, s.enabled ? `следующий запуск: ${time(s.nextRunAt)}` : ''),
      timing(s),
      h('button', { onclick: () => act('PATCH', `/schedules/${s.id}`, { enabled: !s.enabled }) }, s.enabled ? 'Остановить' : 'Включить'),
      h('button', { onclick: () => confirm(`Удалить расписание «${s.title}»?`) && act('DELETE', `/schedules/${s.id}`, undefined, 'Удалено') }, 'Удалить')),
    h('div', { class: 'pre small', style: 'margin-top:6px' }, s.text));
}

function scheduleForm() {
  const who = h('select', {}, S.agents.map((a) => h('option', { value: a.id }, `${a.alias} · ${role(a.roleId).title}`)));
  const title = watch(h('input', { type: 'text', class: 'wide', placeholder: 'Название' })); const text = watch(h('textarea', { placeholder: 'Поручение агенту: что проверить и что делать с найденным' }));
  const every = watch(h('input', { type: 'number', min: 5, placeholder: 'например, 30' })); const fast = watch(h('input', { type: 'number', min: 1, placeholder: 'например, 1' })); const at = watch(h('input', { type: 'text', placeholder: 'ЧЧ:ММ' })); const days = watch(h('input', { type: 'text', placeholder: '1,2,3,4,5 (пусто: каждый день)' })); const hours = watch(h('input', { type: 'text', placeholder: '09:00-21:00 (пусто: круглые сутки)' }));
  return h('div', { class: 'card' }, h('div', { class: 'row' }, field('Кому', who), h('div', { class: 'grow' }, field('Название', title))), field('Поручение', text),
    h('div', { class: 'row' }, field('Каждые N минут', every), field('при движении от N минут', fast), field('или в это время', at), field('по дням недели (1 — понедельник)', days), field('интервал — только в часы', hours)),
    h('div', { class: 'row', style: 'margin-top:8px' }, h('button', { class: 'primary', onclick: () => act('POST', '/schedules', { agentId: who.value, title: title.value, text: text.value, everyMinutes: every.value ? Number(every.value) : null, minMinutes: fast.value ? Number(fast.value) : null, at: at.value.trim() || null, hours: hours.value.trim() || null, days: days.value.trim() ? days.value.split(',').map((x) => Number(x.trim())) : null }, 'Расписание создано') }, 'Создать')));
}

function agentForm() {
  const alias = watch(h('input', { type: 'text', placeholder: 'Имя' })); const r = h('select', {}, S.roles.map((x) => h('option', { value: x.name }, x.title)));
  const boss = h('select', {}, h('option', { value: '' }, 'владельцу'), S.agents.map((a) => h('option', { value: a.id }, a.alias)));
  return h('div', { class: 'card row' }, field('Имя', alias), field('Роль', r), field('Подчиняется', boss),
    h('button', { class: 'primary', onclick: () => alias.value.trim() && act('POST', '/agents', { projectId: S.projectId, alias: alias.value.trim(), role: r.value, reportsTo: boss.value || null }, 'Агент добавлен') }, 'Добавить'));
}

function agentCard(a, depth) {
  const r = role(a.roleId); const note = watch(h('input', { type: 'text', class: 'wide', placeholder: `Написать ${a.alias}: указание или вопрос` }));
  const memory = watch(h('textarea', { value: a.memory, placeholder: 'Память агента пуста' }));
  return h('div', { class: 'card', style: `margin-left:${depth * 26}px` }, h('div', { class: 'row' }, h('span', { class: `dot ${a.running ? 'working' : a.status === 'paused' ? 'paused' : ''}` }), h('b', {}, a.alias), h('span', { class: 'chip' }, r.title), h('span', { class: 'muted small' }, a.running ? 'работает' : a.status === 'paused' ? 'на паузе' : 'ждёт'), h('span', { class: 'grow' }),
      h('span', { class: 'muted small' }, `$${a.costUsd.toFixed(2)}`), a.running ? h('button', { onclick: () => act('POST', `/agents/${a.id}/interrupt`, {}, 'Ход прерван') }, 'Прервать ход') : null,
      h('button', { onclick: () => act('PATCH', `/agents/${a.id}`, { status: a.status === 'paused' ? 'idle' : 'paused' }) }, a.status === 'paused' ? 'Возобновить' : 'Пауза')),
    h('div', { class: 'small muted', style: 'margin-top:4px' }, r.responsibilities),
    a.queued.length ? h('div', { class: 'small', style: 'margin-top:6px' }, 'В очереди: ', a.queued.map((w) => h('span', { class: 'chip', style: 'margin-right:4px' }, w.title))) : null,
    a.lastRun?.summary ? h('div', { class: 'quote small' }, a.lastRun.summary) : null, a.lastRun?.error ? h('div', { class: 'chip bad' }, a.lastRun.error.slice(0, 200)) : null,
    h('div', { class: 'row', style: 'margin-top:8px' }, h('div', { class: 'grow' }, note), h('button', { onclick: () => note.value.trim() && act('POST', `/agents/${a.id}/note`, { text: note.value }, 'Передано') }, 'Отправить')),
    h('details', {}, h('summary', {}, 'Память агента'), memory, h('button', { style: 'margin-top:6px', onclick: () => act('PATCH', `/agents/${a.id}/memory`, { memory: memory.value }, 'Память сохранена') }, 'Сохранить')));
}

function classPicker(selected) {
  const boxes = Object.entries(S.classes).map(([k, v]) => { const cb = h('input', { type: 'checkbox', checked: selected.includes(k), value: k }); return h('label', { class: 'inline', style: 'margin-right:10px' }, cb, v); });
  const el = h('div', { class: 'row' }, boxes); el.values = () => [...el.querySelectorAll('input:checked')].map((x) => x.value);
  el.addEventListener('change', () => { dirty = true; });
  return el;
}

function personaForm(p) {
  const f = { name: watch(h('input', { type: 'text', class: 'wide', value: p?.name ?? '' })), title: watch(h('input', { type: 'text', class: 'wide', value: p?.title ?? '' })), expertise: watch(h('textarea', { value: p?.expertise ?? '' })), address: watch(h('input', { type: 'text', value: p?.address ?? '', placeholder: '@имя или #канал' })), hours: watch(h('input', { type: 'number', value: p?.responseHours ?? 24, min: '1' })), limit: watch(h('input', { type: 'number', value: p?.contactLimitPerWeek ?? '', placeholder: 'без лимита', min: '1' })), notes: watch(h('textarea', { value: p?.notes ?? '', placeholder: 'Как человек предпочитает общаться, что ему важно' })), req: classPicker(p?.classesRequired ?? []), adv: classPicker(p?.classesAdvisory ?? []), subOn: h('input', { type: 'checkbox', checked: p?.substituteOn }), sub: classPicker(p?.substituteClasses ?? []) };
  const body = () => ({ name: f.name.value, title: f.title.value, expertise: f.expertise.value, address: f.address.value, responseHours: Number(f.hours.value) || 24, contactLimitPerWeek: f.limit.value ? Number(f.limit.value) : null, notes: f.notes.value, classesRequired: f.req.values(), classesAdvisory: f.adv.values(), substituteOn: f.subOn.checked, substituteClasses: f.sub.values() });
  return h('div', { class: 'card' }, h('div', { class: 'row' }, h('div', { class: 'grow' }, field('Имя', f.name)), h('div', { class: 'grow' }, field('Должность', f.title))), field('Экспертиза', f.expertise),
    h('div', { class: 'row' }, field('Адрес в канале', f.address), field('Ждём ответа, часов', f.hours), field('Обращений в неделю', f.limit)), field('Ответ обязателен для классов', f.req), field('Только совет для классов', f.adv), field('Заметки', f.notes),
    h('div', { style: 'margin-top:10px' }, h('label', { class: 'inline' }, f.subOn, 'ИИ-подмена включена (отвечает вместо человека, решения помечаются на пересмотр)')), field('Подмена вправе решать классы (только обратимые решения)', f.sub),
    h('div', { class: 'row', style: 'margin-top:10px' }, h('button', { class: 'primary', onclick: () => (p ? act('PATCH', `/personas/${p.id}`, body(), 'Сохранено') : act('POST', '/personas', body(), 'Добавлено')) }, p ? 'Сохранить' : 'Добавить')));
}

function personaCard(p) {
  if (p.isOwner) return h('div', { class: 'card' }, h('b', {}, p.name), ' ', h('span', { class: 'chip acc' }, 'владелец'), h('div', { class: 'small muted' }, 'Вершина иерархии: классифицирует решения, утверждает контакты и сообщения, может вмешаться на любом шаге.'));
  return h('details', { class: 'card' }, h('summary', {}, h('b', {}, p.name), p.title ? ` · ${p.title}` : '', p.substituteOn ? h('span', { class: 'chip warn', style: 'margin-left:8px' }, 'ИИ-подмена') : null, h('span', { class: 'muted small' }, p.expertise ? ` — ${p.expertise.slice(0, 90)}` : '')), personaForm(p));
}

// ------------------------------------------------------------------ live updates
let REQ = null; let reqProject = ''; const reqOpen = new Set(); const reviewOpen = new Set();
/** Does something from the dashboard and shows the result there: the page stays where the owner is. */
async function actHere(method, path, body, okText) { await api(method, path, body); if (okText) toast(okText); REQ = await api('GET', '/assignments'); await load(true); }

/** One thing that waits for the owner, with what can be done about it right here. */
function waitingCard(w, KIND, go) {
  const head = h('div', { class: 'row' }, h('span', { class: 'chip acc' }, w.project), h('span', { class: 'chip warn' }, KIND[w.kind]), w.by ? h('span', { class: 'muted small' }, w.kind === 'message' ? `${w.by} → ${w.to}` : w.kind === 'merge' ? `делал(а) ${w.by}` : `предлагает ${w.by}`) : null, h('span', { class: 'grow' }),
    w.executorUrl ? h('a', { href: w.executorUrl, target: '_blank', rel: 'noopener', class: 'small' }, 'Открыть в sdlc') : null, w.prUrl ? h('a', { href: w.prUrl, target: '_blank', rel: 'noopener', class: 'small' }, 'PR') : null,
    h('button', { onclick: () => go(w) }, 'Подробно'));
  if (w.kind === 'decision') {
    const comment = watch(h('input', { type: 'text', class: 'wide', placeholder: 'Комментарий к решению (необязательно)' }));
    const choose = (key) => actHere('POST', `/decisions/${w.id}/${w.status === 'candidate' ? 'classify' : 'override'}`, w.status === 'candidate' ? { pivotal: w.proposedPivotal, decider: { kind: 'owner' }, chosen: key, comment: comment.value || undefined } : { chosen: key, comment: comment.value || undefined }, `Решено: ${key}`);
    return h('div', { class: 'card attn' }, head, h('div', { style: 'margin-top:6px' }, h('b', {}, w.title)),
      w.context ? h('details', {}, h('summary', {}, 'Суть вопроса'), md(w.context), w.rationale ? h('p', { class: 'small muted' }, `Обоснование рекомендации: ${w.rationale}`) : null) : null,
      h('div', { style: 'margin-top:8px;display:flex;flex-direction:column;gap:6px' }, w.options.map((o) => h('div', { class: 'row' }, h('button', { class: o.key === w.recommendation ? 'primary' : '', onclick: () => choose(o.key) }, `Выбрать ${o.key}`), h('div', { class: 'grow' }, o.label, o.key === w.recommendation ? h('span', { class: 'chip ok', style: 'margin-left:6px' }, 'рекомендация') : null, o.consequences ? h('div', { class: 'small muted' }, o.consequences) : null)))),
      h('div', { class: 'row', style: 'margin-top:8px' }, h('div', { class: 'grow' }, comment),
        w.status === 'candidate' && w.proposedDecider.kind !== 'owner' ? h('button', { title: 'Принять оценку агента: решение примет тот, кого он назвал', onclick: () => actHere('POST', `/decisions/${w.id}/classify`, { pivotal: w.proposedPivotal, decider: w.proposedDecider }, 'Передано') }, `Пусть решает ${w.proposedDeciderName} (выберет ${w.recommendation})`) : null));
  }
  if (w.kind === 'merge') {
    return h('div', { class: 'card attn' }, head, h('div', { style: 'margin-top:6px' }, h('b', {}, w.title)),
      h('div', { class: 'small muted' }, `Работа готова и ждёт слияния в ${w.into}. ${w.accepted ? 'Приёмка пройдена.' : 'Приёмка ещё не пройдена: задача на проверке.'}`),
      h('div', { class: 'row', style: 'margin-top:8px' }, h('button', { class: 'primary', onclick: () => confirm(`Слить «${w.title}» в ${w.into}? Отменить слияние из aya нельзя.`) && actHere('POST', `/tasks/${w.id}/land`, {}, 'Слито') }, 'Слить'),
        w.prUrl ? h('a', { href: w.prUrl, target: '_blank', rel: 'noopener' }, 'Посмотреть PR') : null));
  }
  if (w.kind === 'message') {
    const reason = watch(h('input', { type: 'text', class: 'wide', placeholder: 'Причина, если отклоняешь' }));
    return h('div', { class: 'card attn' }, head, h('div', { class: 'quote pre' }, w.draft),
      h('div', { class: 'row', style: 'margin-top:8px' }, h('button', { class: 'primary', onclick: () => actHere('POST', `/messages/${w.id}/approve`, {}, 'Отправлено') }, 'Одобрить как есть'), h('div', { class: 'grow' }, reason),
        h('button', { onclick: () => (reason.value.trim() ? actHere('POST', `/messages/${w.id}/reject`, { reason: reason.value.trim() }, 'Отклонено') : toast('Напиши причину')) }, 'Отклонить')),
      h('p', { class: 'small muted' }, 'Поправить текст перед отправкой и сохранить урок стиля можно в «Подробно».'));
  }
  if (w.kind === 'person') {
    return h('div', { class: 'card attn' }, head, h('div', { style: 'margin-top:6px' }, h('b', {}, w.title)),
      w.expertise ? h('div', { class: 'small', style: 'margin-top:4px' }, w.expertise) : null,
      h('div', { class: 'small', style: 'margin-top:4px' }, `Зачем: ${w.why}`),
      h('div', { class: 'small muted', style: 'margin-top:4px' }, `Откуда: ${w.source}${w.address ? ` · Slack ${w.address}` : ''}`),
      w.similarTo ? h('div', { class: 'small', style: 'margin-top:4px' }, h('b', {}, 'Похож на уже известных: '), w.similarTo, '. Проверь, не тот ли это человек.') : null,
      h('div', { class: 'row', style: 'margin-top:8px' }, h('button', { class: 'primary', onclick: () => actHere('POST', `/people/${w.id}/decide`, { approve: true }, 'Карточка заведена') }, 'Завести карточку'),
        h('button', { onclick: () => actHere('POST', `/people/${w.id}/decide`, { approve: false }, 'Не заводим') }, 'Не заводить')),
      h('p', { class: 'small muted' }, 'Карточка — это знание о человеке. Писать ему агент сможет только после отдельного одобрения контакта.'));
  }
  return h('div', { class: 'card attn' }, head, h('div', { style: 'margin-top:6px' }, `Контакт: ${w.title}`),
    h('div', { class: 'row', style: 'margin-top:8px' }, h('button', { class: 'primary', onclick: () => actHere('POST', '/contacts', { agentId: w.agentId, personaId: w.personaId, status: 'approved' }, 'Контакт утверждён') }, 'Утвердить'),
      h('button', { onclick: () => actHere('POST', '/contacts', { agentId: w.agentId, personaId: w.personaId, status: 'denied' }, 'Контакт отклонён') }, 'Отклонить')));
}

async function loadRequests() { REQ = await api('GET', '/assignments'); if (route === 'inbox') render(); }

/** An agent's answer as the agent laid it out: headings, lists, tables, bold and code. Built node by node: nothing in the text is treated as markup of the page. */
function md(text) {
  const inline = (t) => t.split(/(\*\*[^*]+\*\*|`[^`]+`|https?:\/\/[^\s)]+)/).filter(Boolean).map((p) => p.startsWith('**') && p.endsWith('**') && p.length > 4 ? h('b', {}, p.slice(2, -2)) : p.startsWith('`') && p.endsWith('`') && p.length > 2 ? h('code', {}, p.slice(1, -1)) : /^https?:\/\//.test(p) ? h('a', { href: p, target: '_blank', rel: 'noopener' }, p) : p);
  const out = []; const lines = text.split('\n'); let i = 0;
  const cells = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    const head = /^(#{1,4})\s+(.*)$/.exec(l);
    if (head) { out.push(h(head[1].length <= 2 ? 'h3' : 'h4', { style: 'margin:14px 0 4px' }, inline(head[2]))); i++; continue; }
    if (l.trim().startsWith('|') && /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1] || '')) {
      const rows = []; const header = cells(l); i += 2;
      while (i < lines.length && lines[i].trim().startsWith('|')) rows.push(cells(lines[i++]));
      out.push(h('div', { class: 'scroll' }, h('table', {}, h('tr', {}, header.map((c) => h('th', {}, inline(c)))), rows.map((r) => h('tr', {}, r.map((c) => h('td', {}, inline(c))))))));
      continue;
    }
    if (/^\s*([-*]|\d+[.)])\s+/.test(l)) {
      const ordered = /^\s*\d/.test(l); const items = [];
      while (i < lines.length) { const m = /^(\s*)([-*]|\d+[.)])\s+(.*)$/.exec(lines[i]); if (m) { items.push(h('li', { style: `margin-left:${Math.min(m[1].length, 8) * 8}px` }, inline(m[3]))); i++; } else if (lines[i].trim() && /^\s{2,}/.test(lines[i]) && items.length) { items[items.length - 1].append(' ', ...inline(lines[i].trim())); i++; } else break; }
      out.push(h(ordered ? 'ol' : 'ul', { style: 'margin:4px 0 8px;padding-left:22px' }, items));
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,4})\s/.test(lines[i]) && !/^\s*([-*]|\d+[.)])\s+/.test(lines[i]) && !lines[i].trim().startsWith('|')) para.push(lines[i++].trim());
    out.push(h('p', { style: 'margin:0 0 8px' }, inline(para.join(' '))));
  }
  return h('div', { style: 'margin-top:10px' }, out);
}

async function loadFeed() { feed = (await api('GET', `/events/history${projectQuery()}${projectQuery() ? '&' : '?'}limit=400`)).events; if (route === 'feed') render(); }

let timer = null;
function connect() {
  const es = new EventSource('/api/events');
  es.addEventListener('event', (m) => {
    const e = JSON.parse(m.data);
    if (!e.projectId || e.projectId === S?.projectId) { feed.push(e); if (feed.length > 600) feed.shift(); }
    clearTimeout(timer); timer = setTimeout(() => load(false), 350);
  });
  // the stream does not replay what was missed: after a break the state is read again
  es.onopen = () => { if (lost) { lost = false; refresh(); } };
  es.onerror = () => { lost = true; es.close(); setTimeout(connect, 2500); };
}
let lost = false;
function refresh() { load(false).catch(() => {}); loadFeed().catch(() => {}); }
// a phone puts a background tab to sleep and drops its stream without a word: coming back to the page reads the state again,
// and a visible page checks once a minute in case the stream died silently
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
window.addEventListener('pageshow', (e) => { if (e.persisted) refresh(); });
setInterval(() => { if (!document.hidden && !acting) refresh(); }, 60_000);

load(true).then(() => { connect(); loadFeed(); }).catch(() => { $('#page').replaceChildren(h('div', { class: 'card' }, 'Нет доступа. Открой ссылку с токеном из журнала сервиса (вида /?t=…).')); });
