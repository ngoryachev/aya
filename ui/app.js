// aya: the owner's console. Preact + htm from node_modules through an import map: no build step.
// Each page reads only what it shows (/api/meta, /api/summary, /api/decisions…) and follows the server's `changed`
// batches: an entity on screen is read again by itself, a list only when something new may belong to it. A card the
// owner works with (an action on its way, a field in focus or edited, a form open, text selected) does not change
// under his hands: a strip says that it changed, and shows the new state when he asks or when he is done.

import { h, render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import htm from 'htm';
import { act, errorBar, get, toast } from './api.js';
import { actedHere, connect, inProject, onEvent, onStatus, release, useEntity, useHeld, useQuery, useStableList } from './store.js';
import { md } from './md.js';
import { memoryUi } from './memory.js';

const html = htm.bind(h);

// ------------------------------------------------------------------ what every page knows: the shell's meta
let M = { projects: [], roles: [], personas: [], agents: [], classes: {}, reasonTitles: {}, revertReasons: {}, taskStatuses: [] };
let P = null;   // the project on screen
const agent = (id) => M.agents.find((a) => a.id === id);
const role = (id) => M.roles.find((r) => r.id === id);
const persona = (id) => M.personas.find((p) => p.id === id);
const project = () => M.projects.find((x) => x.id === P);
const agentName = (id) => { const a = agent(id); return a ? `${a.alias} · ${role(a.roleId)?.title ?? ''}` : id; };
const pq = (path, extra = '') => `${path}${path.includes('?') ? '&' : '?'}project=${encodeURIComponent(P ?? '')}${extra ? `&${extra}` : ''}`;
const time = (iso) => (iso ? new Date(iso).toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' }) : '');
const date = (iso) => (iso ? new Date(iso).toLocaleString('ru', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '');
const pct = (x) => (x == null ? '—' : `${Math.round(x * 100)}%`);
const STATUS_RU = { open: 'открыта', in_progress: 'в работе', blocked: 'заблокирована', verify: 'на приёмке', done: 'готова', cancelled: 'отменена', obsolete: 'неактуальна' };
const STATUS_CHIP = { in_progress: 'acc', blocked: 'bad', verify: 'warn', done: 'ok' };
const KIND_RU = { decision_package: 'пакет решения', question: 'вопрос', status: 'статус', qa_handoff: 'передача тестировщикам', tracker: 'комментарий в трекере', tracker_status: 'смена статуса в трекере', read: 'чтение Slack', review_mark: 'отметка ревью в канале', review_request: 'объявление PR в канале', thread_reply: 'ответ в тред канала', reaction: 'реакция в Slack' };
const MSG_RU = { pending_contact: 'ждёт утверждения контакта', pending_approval: 'ждёт одобрения', sent: 'отправлено', blocked: 'остановлено политикой', rejected: 'отклонено', received: 'получено' };
const IMPORTANCE_RU = { low: 'низкая', medium: 'средняя', high: 'высокая' };
const SCOPE_RU = { all: 'все сообщения', role: 'роль', persona: 'адресат' };
const ALL_KINDS = ['task', 'decision', 'message', 'assignment', 'agent', 'checkpoint', 'goal', 'project', 'meta'];

/**
 * The project is kept for this tab: another tab (a goal's board of another project, say) choosing its own must not
 * move this one. The last choice anywhere is what a new tab opens with.
 */
let setChosen = () => {};
/** A link from a notification names its project: the console opens on it, and the address is left clean. */
function linkedProject() {
  const u = new URL(location.href); const id = u.searchParams.get('project');
  if (!id) return null;
  u.searchParams.delete('project'); history.replaceState(null, '', u.pathname + u.search + u.hash);
  sessionStorage.setItem('aya.project', id); localStorage.setItem('aya.project', id);
  return id;
}
function chooseProject(id) { sessionStorage.setItem('aya.project', id); localStorage.setItem('aya.project', id); setChosen(id); }

// ------------------------------------------------------------------ small parts
const Empty = ({ children }) => html`<div class="empty">${children}</div>`;
const Loading = () => html`<div class="empty">Загружаю…</div>`;
const Section = ({ title, count, children }) => html`<h2>${title}${count != null ? html`<span class="count">${count}</span>` : null}</h2>${children}`;
const Field = ({ label, children }) => html`<div class="field"><label>${label}</label>${children}</div>`;
const Chip = ({ cls = '', children, ...p }) => html`<span class=${`chip ${cls}`} ...${p}>${children}</span>`;

/** A draft the owner types: it follows the saved value until he changes it, then it is his until it is sent. */
function useDraft(initial) {
  const [st, set] = useState({ v: initial ?? '', touched: false });
  const base = useRef(initial ?? '');
  useEffect(() => { if (!st.touched && (initial ?? '') !== base.current) set({ v: initial ?? '', touched: false }); base.current = initial ?? ''; }, [initial]);
  return { value: st.v, dirty: st.touched && st.v !== (initial ?? ''), set: (v) => set({ v, touched: true }), reset: (v = initial ?? '') => set({ v, touched: false }) };
}
const TextInput = ({ draft, wide, ...p }) => html`<input type="text" class=${wide ? 'wide' : ''} value=${draft.value} onInput=${(e) => draft.set(e.currentTarget.value)} data-dirty=${draft.dirty ? '1' : null} ...${p} />`;
/** A text box keeps the size the owner gave it, by what it is for, across pages and reloads of the data. */
const sizes = new Map();
function TextArea({ draft, sizeKey, ...p }) {
  const ref = useRef(null);
  useEffect(() => {
    const el = ref.current; if (!el) return undefined;
    const key = sizeKey ?? `${location.hash}|${p.placeholder ?? ''}`;
    const s = sizes.get(key); if (s) { el.style.height = s.h; if (s.w) el.style.width = s.w; }
    const keep = () => { if (el.style.height || el.style.width) sizes.set(key, { h: el.style.height, w: el.style.width }); };
    const ro = new ResizeObserver(() => { if (el.isConnected && el.offsetHeight) keep(); }); ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return html`<textarea ref=${ref} value=${draft.value} onInput=${(e) => draft.set(e.currentTarget.value)} data-dirty=${draft.dirty ? '1' : null} ...${p}></textarea>`;
}
/** Compressed memory of a project or an agent, and its settings: drawn with the parts above (ui/memory.js). */
const { MemoryPanel, MemoryFold, MemoryCompression } = memoryUi({ html, Act, Card, Section, Chip, Empty, Loading, TextArea, TextInput, useDraft, Field });

/**
 * A button that does something on the server. While it runs the button is busy (its card holds still) and a second
 * press sends nothing; the request carries an id, so a retry after a lost answer is not done twice.
 */
function Act({ method = 'POST', path, body, ok, confirm: ask, then, cls = '', title, disabled, children }) {
  const [busy, setBusy] = useState(false);
  const run = async (e) => {
    e?.preventDefault?.(); e?.stopPropagation?.();
    if (busy) return;
    if (ask && !window.confirm(typeof ask === 'function' ? ask() : ask)) return;
    const b = typeof body === 'function' ? body() : body;
    if (b === false) return;
    const el = e?.currentTarget;
    setBusy(true);
    try { const r = await act(method, path, b); actedHere(el); if (ok) toast(ok); await then?.(r); } catch { /* on the error bar */ } finally { setBusy(false); release(); }
  };
  return html`<button class=${`${cls}${busy ? ' busy' : ''}`} title=${title} disabled=${disabled || busy} data-busy=${busy ? '1' : null} onClick=${run}>${children}</button>`;
}

/** A card that holds still while the owner works with it. `gone`: the item left its list; it stays until he lets it go. */
function Card({ k, value, gone, drop, cls = 'card', render: draw }) {
  const held = useHeld(value, k);
  return html`<div ref=${held.ref} class=${cls} data-key=${k}>
    ${gone ? html`<button class="strip" onClick=${drop}>Уже не здесь: решено в другом месте. Убрать</button>`
      : held.changed ? html`<button class="strip" onClick=${held.show}>Изменилось: показать</button>` : null}
    ${draw(held.shown)}
  </div>`;
}
/**
 * A list of cards keyed by id: an item that left the list while held stays until let go. With `entity`, each card
 * is read again by itself when a change names it ({kind, url(id)}), and the new state goes through the same hold.
 */
function Cards({ items, keyOf = (x) => x.id, cls, render: draw, empty, entity }) {
  const list = useStableList(items, keyOf);
  if (!list.length) return empty ? html`<${Empty}>${empty}<//>` : null;
  return list.map((x) => {
    const c = typeof cls === 'function' ? cls(x.item) : cls;
    return entity ? html`<${EntityCard} key=${x.key} k=${x.key} entity=${entity} item=${x.item} gone=${x.gone} drop=${x.drop} cls=${c} render=${draw} />`
      : html`<${Card} key=${x.key} k=${x.key} value=${x.item} gone=${x.gone} drop=${x.drop} cls=${c} render=${draw} />`;
  });
}
function EntityCard({ k, entity, item, gone, drop, cls, render: draw }) {
  const live = useEntity(entity.kind, item.id, item, entity.url(item.id));
  return html`<${Card} k=${k} value=${live ?? item} gone=${gone || live === null} drop=${drop} cls=${cls} render=${draw} />`;
}

// ------------------------------------------------------------------ the shell
const PAGES = [['overview', 'Обзор'], ['inbox', 'Поручения'], ['decisions', 'Решения'], ['messages', 'Сообщения'], ['tasks', 'Задачи'], ['team', 'Команда'], ['style', 'Стиль общения'], ['autonomy', 'Автономия'], ['knowledge', 'Знания'], ['feed', 'Лента'], ['guard', 'Журнал команд'], ['classes', 'Таблица классов'], ['world', 'Внешний мир']];
// a page may name what it shows: #goal/<id>, #decision/<id>, #task/<id>, #thread/<id>
const parseRoute = () => { const [page, ...rest] = (location.hash.slice(1) || 'overview').split('/'); return [page || 'overview', rest.join('/') || null]; };

function ErrorBar() {
  const [list, setList] = useState(errorBar.list());
  useEffect(() => errorBar.subscribe(setList), []);
  if (!list.length) return null;
  return html`<div id="errors" role="alert">${list.map((e) => html`<div class="err-row" key=${e.key}>
    <span class="grow"><b>Не выполнено:</b> ${e.text} <span class="muted small">(${e.what}, ${time(e.at.toISOString())})</span></span>
    ${e.retry ? html`<button onClick=${() => { errorBar.dismiss(e.key); e.retry(); }}>Повторить</button>` : null}
    <button onClick=${() => errorBar.dismiss(e.key)} aria-label="Закрыть">✕</button></div>`)}</div>`;
}

function LiveDot() {
  const [on, setOn] = useState(true);
  useEffect(() => onStatus(setOn), []);
  return on ? null : html`<span class="chip warn" title="Связь с сервером прервалась: переподключаюсь, страница будет перечитана">нет связи</span>`;
}

function App() {
  const [[route, arg], setRoute] = useState(parseRoute());
  const [chosen, choose] = useState(() => linkedProject() || sessionStorage.getItem('aya.project') || localStorage.getItem('aya.project') || '');
  const [navOpen, setNavOpen] = useState(false);
  setChosen = choose;
  useEffect(() => { const f = () => { setRoute(parseRoute()); setNavOpen(false); window.scrollTo(0, 0); }; window.addEventListener('hashchange', f); return () => window.removeEventListener('hashchange', f); }, []);
  const meta = useQuery(`/meta${chosen ? `?project=${encodeURIComponent(chosen)}` : ''}`, { kinds: ['project', 'agent', 'meta'], throttle: 500, match: (it, d) => it.kind !== 'agent' || !d?.agents?.some((a) => a.id === it.id) });
  if (meta.data) { M = meta.data; P = meta.data.projectId; }
  useEffect(() => { if (P) sessionStorage.setItem('aya.project', P); }, [P]);
  const summary = useQuery(P ? `/summary?project=${encodeURIComponent(P)}` : null, { kinds: ALL_KINDS, match: inProject(P), throttle: 2000 });

  if (meta.error?.status === 401) return html`<div class="card" style="margin:20px">Нет доступа. Ссылка из уведомления пускает сутки: открой свежую или ссылку с токеном из журнала сервиса (вида /?t=…).</div>`;
  if (!meta.data) return html`<div style="padding:20px">${meta.error ? html`<div class="card">Сервер недоступен: ${meta.error.message}. Повторю сам.</div>` : html`<${Loading} />`}</div>`;
  const att = summary.data?.attention ?? {};
  const p = project();
  const showNew = route === 'new' || !P;
  const Page = showNew ? NewProject : (VIEWS[route] || VIEWS.overview);
  return html`
    <div id="app" class=${navOpen ? 'nav-open' : ''}>
      <aside id="nav">
        <div class="brand">aya</div>
        ${PAGES.map(([id, title]) => html`<a key=${id} href=${`#${id}`} class=${route === id ? 'on' : ''}>${title}${att[id] ? html`<span class="badge">${att[id]}</span>` : null}</a>`)}
      </aside>
      <div id="main">
        <header id="top">
          <button class="menu" aria-label="Меню" onClick=${() => setNavOpen(!navOpen)}>☰${att.decisions || att.messages ? html`<span class="badge">${(att.decisions || 0) + (att.messages || 0)}</span>` : null}</button>
          ${M.projects.length ? html`<select value=${P} onChange=${(e) => { chooseProject(e.currentTarget.value); if (arg) location.hash = '#overview'; }}>${M.projects.map((x) => html`<option key=${x.id} value=${x.id}>${x.name}</option>`)}</select>` : html`<span class="muted">Проектов пока нет</span>`}
          ${p ? html`<${Chip} cls=${p.status === 'active' ? 'ok' : 'warn'}>${p.status === 'active' ? 'идёт' : 'на паузе'}<//>` : null}
          ${p ? html`<${Act} method="PATCH" path=${`/projects/${p.id}`} body=${{ status: p.status === 'active' ? 'paused' : 'active' }}>${p.status === 'active' ? 'Пауза' : 'Возобновить'}<//>` : null}
          <${LiveDot} />
          <span class="spacer"></span>
          ${p ? html`<${ProjectSwitches} p=${p} />` : html`<button onClick=${() => { location.hash = '#new'; }}>Новый проект</button>`}
        </header>
        <${ErrorBar} />
        <main id="page"><${Page} key=${`${route}|${arg ?? ''}|${showNew ? '' : P}`} arg=${arg} summary=${summary.data} /></main>
      </div>
    </div>`;
}

/** Whether the screen matches a media query, kept up to date. */
function useMedia(q) {
  const [on, setOn] = useState(() => matchMedia(q).matches);
  useEffect(() => { const m = matchMedia(q); const f = () => setOn(m.matches); m.addEventListener('change', f); return () => m.removeEventListener('change', f); }, [q]);
  return on;
}
function ProjectSwitches({ p }) {
  const wide = useMedia('(min-width: 900px)');
  const sel = (label, field, options, title) => html`<label class="inline" title=${title}>${label}
    <select value=${p[field]} onChange=${(e) => act('PATCH', `/projects/${p.id}`, { [field]: e.currentTarget.value }).then(() => toast('Изменено'), () => {})}>${options.map(([v, t]) => html`<option key=${v} value=${v}>${t}</option>`)}</select></label>`;
  const controls = html`
    ${sel('Сливает:', 'mergeBy', [['owner', 'я сам'], ['techlead', 'техлид']])}
    ${sel('Приёмка:', 'acceptance', [['people', 'люди'], ['executor', 'сама команда']], 'Кто принимает готовую работу. Люди: ПМ передаёт пакет тестировщикам. Сама команда: работе исполнителя хватает его фазы тестов, а то, что разработчик сделал сам, проверяет агент-тестировщик')}
    ${sel('Способ слияния:', 'mergeMethod', [['rebase', 'rebase'], ['squash', 'squash'], ['merge', 'merge']], 'Как сливается PR, который разработчик открыл сам, без исполнителя')}
    ${sel('Подпись:', 'signature', [['full', 'имя и роль'], ['role', 'только роль'], ['none', 'без подписи']], 'Что шлюз ставит перед сообщением агента человеку и перед комментарием в трекере')}
    <${Act} path="/sync" body=${{}} ok="Сверено с исполнителем">Сверить с исполнителем<//>
    <button onClick=${() => { location.hash = '#new'; }}>Новый проект</button>`;
  // on a wide screen they stand in the bar; on a phone they fold under one button
  return wide ? controls : html`<details class="switches"><summary>Настройки проекта, новый проект</summary><div class="row">${controls}</div></details>`;
}

// ------------------------------------------------------------------ new project
function NewProject() {
  const f = { name: useDraft(''), goal: useDraft(''), repo: useDraft(''), pipe: useDraft(''), tracker: useDraft(''), budget: useDraft('') };
  return html`<h1>Новый проект</h1><div class="card">
    <${Field} label="Название"><${TextInput} wide draft=${f.name} placeholder="Название" /><//>
    <${Field} label="Цель"><${TextArea} draft=${f.goal} placeholder="Цель проекта: что должно получиться" /><//>
    <${Field} label="Репозиторий (локальный путь)"><${TextInput} wide draft=${f.repo} placeholder="/путь/к/локальному/клону" /><//>
    <div class="row">
      <${Field} label="Исполнитель"><select><option value="sdlc">sdlc</option></select><//>
      <${Field} label="Пайплайн исполнителя"><${TextInput} draft=${f.pipe} placeholder="по умолчанию" /><//>
      <${Field} label="Проект в трекере"><${TextInput} draft=${f.tracker} placeholder="например DEMO" /><//>
      <${Field} label="Бюджет агентов, $"><input type="number" min="1" placeholder="без лимита" value=${f.budget.value} onInput=${(e) => f.budget.set(e.currentTarget.value)} /><//>
    </div>
    <p class="muted small" style="margin-top:10px">Команда создаётся сразу: ПМ, техлид, архитектор и два разработчика. ПМ начнёт с разбора цели на задачи.</p>
    <div class="row" style="margin-top:10px">
      <${Act} cls="primary" path="/projects" body=${() => ({ name: f.name.value, goal: f.goal.value, repoPath: f.repo.value || null, executor: 'sdlc', pipeline: f.pipe.value || null, trackerProject: f.tracker.value || null, budgetUsd: f.budget.value ? Number(f.budget.value) : null })}
        then=${(p) => { chooseProject(p.id); location.hash = '#overview'; }}>Создать и запустить<//>
      ${P ? html`<button onClick=${() => { location.hash = '#overview'; }}>Отмена</button>` : null}
    </div></div>`;
}

// ------------------------------------------------------------------ overview
const Stat = ({ n, l, href, attn }) => (href ? html`<a class=${`card stat ${attn ? 'attn' : ''}`} href=${href} style="text-decoration:none;color:inherit"><div class="n">${n}</div><div class="l">${l}</div></a>`
  : html`<div class=${`card stat ${attn ? 'attn' : ''}`}><div class="n">${n}</div><div class="l">${l}</div></div>`);

function Overview({ summary: s }) {
  const p = project();
  if (!p || !s) return html`<${Loading} />`;
  const m = s.metrics; const goals = (s.goals || []).filter((g) => g.status === 'active'); const by = s.tasks.byStatus;
  return html`
    <h1>${p.name}</h1><p class="muted pre">${p.goal}</p>
    <${Section} title="Требует твоего внимания"><div class="grid">
      <${Stat} n=${s.attention.decisions} l="решений ждут тебя" href="#decisions" />
      <${Stat} n=${s.attention.messages} l="сообщений и контактов на одобрение" href="#messages" />
      <${Stat} n=${by.blocked ?? 0} l="задач заблокировано" href="#tasks" />
      <${Stat} n=${s.checkpointsOpen} l="чекпоинтов исполнителя в работе" />
    </div><//>
    <${Section} title="Цели" count=${goals.length}>${goals.length ? html`<div class="grid wide">${goals.map((g) => html`<${GoalCard} key=${g.id} g=${g} />`)}</div>` : html`<div class="muted small">Активных целей нет. Завести цель можно на странице «Задачи».</div>`}<//>
    <${Section} title="Задачи" count=${s.tasks.total}><div class="row">${Object.keys(STATUS_RU).filter((k) => by[k]).map((k) => html`<${Chip} key=${k} cls=${STATUS_CHIP[k] || ''}>${STATUS_RU[k]}: ${by[k]}<//>`)}${!s.tasks.total ? html`<${Empty}>ПМ ещё не завёл задачи.<//>` : null}</div><//>
    <${Section} title="Репозитории" count=${p.repos.length}><${Card} k="repos" value=${p} render=${(x) => html`<${ProjectRepos} p=${x} />`} /><//>
    <${Section} title="Интеграционные ветки"><${Card} k="ib" value=${p.integrationBranches} render=${() => html`<${OneLine} p=${p} field="integrationBranches" placeholder="имена веток через запятую, например feature/big-thing" text="Ветки, где работа собирается и проверяется потом целиком. Если слияние делегировано техлиду, в них он сливает сам, без одобрения ревьюера и приёмки. В остальные ветки — только принятые задачи." />`} /><//>
    <${Section} title="Ветки по одобрению ревьюера"><${Card} k="rb" value=${p.reviewedBranches} render=${() => html`<${OneLine} p=${p} field="reviewedBranches" placeholder="repo:branch через запятую, например screen-builder:develop" text="Ветки, куда техлид сливает сданную задачу сразу после одобрения PR ревьюером, а тестировщики проверяют её там позже. Без репозитория правило действует во всех репозиториях проекта." />`} /><//>
    <${Section} title="Каналы для ответов"><${Card} k="wc" value=${p.writeChannels} render=${() => html`<${OneLine} p=${p} field="writeChannels" placeholder="идентификаторы каналов через запятую, например C0BE6GMPWDN" text="Каналы Slack, где команда может отвечать в тредах от твоего имени. Каждый ответ ждёт твоего одобрения на странице «Сообщения». Новых тем в канале команда не заводит. Пусто: в каналы она не пишет вообще." />`} /><//>
    <${Section} title="Канал ревью"><${Card} k="rc" value=${[p.reviewChannel, p.reviewers, p.announceSince]} render=${() => html`<${ReviewChannel} p=${p} />`} /><//>
    <${Section} title="Изоляция и бот проекта"><${Card} k="priv" value=${[p.isolated, p.telegram]} render=${() => html`<${ProjectPrivacy} p=${p} />`} /><//>
    <${Section} title="Память проекта"><${MemoryPanel} scope="project" id=${p.id} text="Журнал общих заметок команды. Агенты дополняют его сами, ты можешь править. После сжатия агенты видят правила, основное и строку на тему; новые записи приходят в начале новой сессии. Что ты уберёшь из журнала, следующее сжатие уберёт и из тем." placeholder="Память проекта пуста" journalSave=${(v) => ['PATCH', `/projects/${p.id}`, { memory: v }]} /><//>
    <${Section} title="Общая память"><${MemoryCard} url="/memory/global" kinds=${['meta']} text="Твои правила для всех проектов и всех ролей. Их видит каждый агент в начале каждого хода. Пишешь их только ты." placeholder="Общая память пуста" save=${(v) => ['PUT', '/memory', { memory: v }]} /><//>
    <${Section} title="Команда"><div class="row">${s.agents.map((x) => { const a = agent(x.id); return a ? html`<${Chip} key=${x.id}><span class=${`dot ${x.running ? 'working' : x.status === 'paused' ? 'paused' : ''}`}></span> ${a.alias} · ${role(a.roleId)?.title ?? ''}${x.queued ? ` (в очереди ${x.queued})` : ''}<//>` : null; })}</div><//>
    <${Section} title="Метрики"><div class="grid">
      <${Stat} n=${pct(m.selfAssessmentMatch)} l="самооценка агентов совпала с твоей" /><${Stat} n=${pct(m.recommendationMatch)} l="рекомендаций агентов принято" />
      <${Stat} n=${m.misses} l="пропусков: автономное решение, которое ты отменил" /><${Stat} n=${m.decisions.autonomous} l="решений принято автономно" />
      <${Stat} n=${m.expertRequests} l="обращений к экспертам" /><${Stat} n=${m.ownerActions} l="твоих действий" /><${Stat} n=${`$${m.spentUsd.toFixed(2)}`} l="расход агентов" />
    </div><//>`;
}

/** A text the owner edits and saves, read when its page is opened. */
function MemoryCard({ url, kinds, text, placeholder, save }) {
  const q = useQuery(url, { kinds, match: inProject(P) });
  const draft = useDraft(q.data?.memory ?? '');
  if (!q.data) return html`<div class="card"><${Loading} /></div>`;
  const [method, path, body] = save(draft.value);
  return html`<${Card} k=${url} value=${q.data.memory} render=${() => html`<p class="muted small">${text}</p>
    <${TextArea} draft=${draft} placeholder=${placeholder} sizeKey=${url} />
    <${Act} method=${method} path=${path} body=${body} ok="Память сохранена" then=${() => draft.reset(draft.value)}>Сохранить<//>`} />`;
}

function OneLine({ p, field, placeholder, text }) {
  const d = useDraft(p[field] || '');
  return html`<p class="muted small">${text}</p><div class="row"><div class="grow"><${TextInput} wide draft=${d} placeholder=${placeholder} /></div>
    <${Act} method="PATCH" path=${`/projects/${p.id}`} body=${() => ({ [field]: d.value.trim() || null })} ok="Сохранено" then=${() => d.reset(d.value.trim())}>Сохранить<//></div>`;
}

function ProjectRepos({ p }) {
  const f = { name: useDraft(''), path: useDraft(''), branch: useDraft('') };
  const [open, setOpen] = useState(false);
  const body = (repos) => ({ repos: repos.map((r) => ({ name: r.name, path: r.path, baseBranch: r.baseBranch || null })) });
  return html`<p class="muted small">Команда делает себе клон каждого репозитория, и каждый агент получает свою рабочую копию. Когда репозиториев несколько, задача в коде относится к одному из них, по имени.</p>
    ${p.repos.length ? html`<div class="scroll"><table><tbody><tr><th>Имя</th><th>Локальный клон</th><th>Ветка проекта</th><th></th></tr>
      ${p.repos.map((r) => html`<tr key=${r.name}><td><b>${r.name}</b></td><td class="small">${r.path}</td><td>${r.baseBranch || 'основная'}</td>
        <td><${Act} method="PATCH" path=${`/projects/${p.id}`} confirm=${`Отвязать репозиторий «${r.name}» от проекта? Сам репозиторий и рабочие копии агентов останутся на диске.`} body=${body(p.repos.filter((x) => x.name !== r.name))} ok="Отвязан">Отвязать<//></td></tr>`)}</tbody></table></div>` : html`<${Empty}>Репозиториев нет: агенты работают без кода.<//>`}
    <details onToggle=${(e) => setOpen(e.currentTarget.open)} data-form=${open ? 'open' : null}><summary>Добавить репозиторий</summary>
      <div class="row"><${Field} label="Имя"><${TextInput} draft=${f.name} placeholder="например, aya" /><//><div class="grow"><${Field} label="Локальный клон"><${TextInput} wide draft=${f.path} placeholder="/путь/к/локальному/клону" /><//></div><${Field} label="Ветка проекта"><${TextInput} draft=${f.branch} placeholder="пусто: основная ветка" /><//></div>
      <${Act} cls="primary" method="PATCH" path=${`/projects/${p.id}`} body=${() => body([...p.repos, { name: f.name.value.trim(), path: f.path.value.trim(), baseBranch: f.branch.value.trim() }])} ok="Репозиторий добавлен" then=${() => { f.name.reset(''); f.path.reset(''); f.branch.reset(''); }}>Добавить<//>
    </details>`;
}

function ReviewChannel({ p }) {
  const id = useDraft(p.reviewChannel || ''); const who = useDraft(p.reviewers || ''); const on = !!p.announceSince;
  return html`<p class="muted small">Канал Slack, где команда объявляет PR на ревью. Нужен идентификатор канала, а не название. Что это твой PR и что ты сделал ревью, aya читает на GitHub сама; тексты шаблонные.</p>
    <div class="row"><${Field} label="Канал"><${TextInput} draft=${id} placeholder="например, C0AR331R3ED" /><//><div class="grow"><${Field} label="Кого звать на ревью твоих PR"><${TextInput} wide draft=${who} placeholder="идентификаторы Slack через запятую, например U06M8H9RECQ" /><//></div>
      <${Act} method="PATCH" path=${`/projects/${p.id}`} body=${() => ({ reviewChannel: id.value.trim() || null, reviewers: who.value.trim() || null })} ok="Сохранено" then=${() => { id.reset(id.value.trim()); who.reset(who.value.trim()); }}>Сохранить<//></div>
    <ul class="small" style="margin:10px 0 0;padding-left:18px">
      <li>Твои ревью: когда ты проверил открытый PR, техлид ставит на его сообщение ✅ или 💬 и строку в тред.</li>
      <li>${on ? `Твои PR: объявляются в канале, если созданы после ${new Date(p.announceSince).toLocaleString('ru')}. ` : 'Твои PR в канале не объявляются. '}
        <${Act} method="PATCH" path=${`/projects/${p.id}`} body=${() => ({ announceSince: on ? null : new Date().toISOString() })} ok=${on ? 'Выключено' : 'Включено с этого момента'}>${on ? 'Выключить' : 'Включить с этого момента'}<//></li>
    </ul>`;
}

function ProjectPrivacy({ p }) {
  const [isolated, setIsolated] = useState(!!p.isolated);
  const tokenEnv = useDraft(p.telegram?.tokenEnv || ''); const chatId = useDraft(p.telegram?.chatId || '');
  return html`<label class="row"><input type="checkbox" checked=${isolated} onChange=${(e) => setIsolated(e.currentTarget.checked)} data-dirty=${isolated !== !!p.isolated ? '1' : null} /><span>Изолированный проект</span>
      <${Act} method="PATCH" path=${`/projects/${p.id}`} body=${() => ({ isolated })} ok="Сохранено">Сохранить<//></label>
    <p class="muted small">Что выучено из твоих замечаний здесь, остаётся правилом этого проекта и не уходит другим командам. Агенты проекта не читают правила, выученные в других проектах; твою общую память читают.</p>
    <p class="muted small" style="margin-top:10px">Свой Telegram-бот: что ты пишешь ему, получает старший агент проекта; новости проекта идут туда, а не в общий чат. Токен в базу проекта не пишется: сохрани его в «Ключах» (страница «Команда») и укажи здесь имя ключа.</p>
    <div class="row"><div class="grow"><${TextInput} wide draft=${tokenEnv} placeholder="имя ключа с токеном, например OWN_BOT_TOKEN" /></div><${TextInput} draft=${chatId} placeholder="id чата, например 123456789" />
      <${Act} method="PATCH" path=${`/projects/${p.id}`} body=${() => ({ telegram: tokenEnv.value.trim() && chatId.value.trim() ? { tokenEnv: tokenEnv.value.trim(), chatId: chatId.value.trim() } : null })} ok="Сохранено" then=${() => { tokenEnv.reset(tokenEnv.value.trim()); chatId.reset(chatId.value.trim()); }}>Сохранить<//></div>`;
}

// ------------------------------------------------------------------ goals
const STATE = { not_started: ['○', 'не начата'], in_progress: ['▶', 'в работе'], check: ['🔎', 'ждёт проверки'], accepted: ['✓', 'принята'], paused: ['⏸', 'на паузе'], blocked: ['⛔', 'заблокирована'] };
const BLOCKER = { decision: ['🧭', 'решение ждёт тебя'], approval: ['✉️', 'сообщение ждёт одобрения'], reply: ['⏳', 'ждём ответа'], blocked: ['🚧', 'заблокировано'], gap: ['🧰', 'нечем сделать'], external: ['👥', 'чужая работа'] };
const dueText = (d) => new Date(`${d}T00:00`).toLocaleDateString('ru', { day: 'numeric', month: 'long', year: 'numeric' });
/** The day of a moment, as the owner reads it. */
const dayText = (iso) => (iso ? new Date(iso).toLocaleDateString('ru', { day: 'numeric', month: 'long' }) : '');

function GoalCard({ g }) {
  const c = g.counts || { accepted: 0, total: 0, blockers: 0, owner: 0 };
  return html`<a class=${`card goal-card ${c.owner ? 'attn' : ''}`} href=${`#goal/${g.id}`}><h3>🎯 ${g.title}</h3>
    ${g.doneCriterion ? html`<div class="small pre">${g.doneCriterion}</div>` : null}${g.dueDate ? html`<div class="small muted">срок: ${dueText(g.dueDate)}</div>` : null}
    <div class="bar"><div style=${`width:${c.total ? Math.round((c.accepted / c.total) * 100) : 0}%`}></div></div>
    <div class="small" style="margin-top:6px">принято ${c.accepted} из ${c.total} · блокеров ${c.blockers} · из них ждут тебя <b class=${c.owner ? 'bad' : ''}>${c.owner}</b></div></a>`;
}
const GoalStatus = ({ g }) => html`<label class="inline">Статус:<select value=${g.status} onChange=${(e) => act('PATCH', `/goals/${g.id}`, { status: e.currentTarget.value }).then(() => toast('Изменено'), () => {})}>${[['active', 'в работе'], ['achieved', 'достигнута'], ['dropped', 'снята']].map(([v, t]) => html`<option key=${v} value=${v}>${t}</option>`)}</select></label>`;

function GoalForm() {
  const f = { title: useDraft(''), crit: useDraft(''), due: useDraft('') }; const [open, setOpen] = useState(false);
  return html`<details onToggle=${(e) => setOpen(e.currentTarget.open)} data-form=${open ? 'open' : null}><summary>Новая цель</summary><div class="card">
    <${Field} label="Цель"><${TextInput} wide draft=${f.title} placeholder="Что должно получиться" /><//>
    <${Field} label="Критерий готовности"><${TextArea} draft=${f.crit} placeholder="Критерий готовности: как понять, что цель достигнута" /><//>
    <${Field} label="Срок"><input type="date" value=${f.due.value} onInput=${(e) => f.due.set(e.currentTarget.value)} /><//>
    <p class="muted small" style="margin-top:8px">ПМ привяжет к цели её задачи и разложит их по трекам. С первой активной целью у ПМ появляется расписание «Виджеты целей».</p>
    <div class="row" style="margin-top:10px"><${Act} cls="primary" path="/goals" body=${() => ({ projectId: P, title: f.title.value, doneCriterion: f.crit.value, dueDate: f.due.value || null })} ok="Цель заведена" then=${() => { f.title.reset(''); f.crit.reset(''); f.due.reset(''); }}>Завести цель<//></div></div></details>`;
}

function GoalPage({ arg }) {
  const q = useQuery(`/goals/${encodeURIComponent(arg)}/widget`, { kinds: ['task', 'decision', 'message', 'goal', 'meta', 'checkpoint'], throttle: 1000 });
  const [openRuns, setOpenRuns] = useState(new Set());
  const W = q.data;
  // a goal of another project switches the console to that project
  useEffect(() => { if (W?.goal && W.goal.projectId !== P) chooseProject(W.goal.projectId); }, [W?.goal?.projectId]);
  if (q.error?.status === 404) return html`<h1>Цель</h1><${Empty}>Такой цели нет.<//>`;
  if (!W?.goal) return html`<h1>Цель</h1><${Loading} />`;
  const g = W.goal; const c = W.counts;
  const layoutBy = g.layoutBy ? `${agent(g.layoutBy)?.alias ?? (g.layoutBy === 'owner' ? 'владелец' : g.layoutBy)}, ${date(g.layoutAt)}` : 'по зависимостям задач';
  const item = (x) => {
    if (x.kind === 'task') return html`<${TaskLine} t=${x} />`;
    if (x.kind === 'blocker') return html`<${BlockerBox} b=${x} />`;
    const key = x.items[0].taskId; const open = openRuns.has(key);
    const toggle = () => { const n = new Set(openRuns); if (open) n.delete(key); else n.add(key); setOpenRuns(n); };
    return html`<button class="gw-line gw-accepted gw-run" title=${open ? 'Свернуть' : x.items.map((t) => t.title).join('\n')} onClick=${toggle}><span class="gw-icon">✓</span><span class="gw-label">${open ? `${x.count} принято, свернуть` : `${x.count}`}</span></button>${open ? x.items.map((t) => html`<${TaskLine} key=${t.taskId} t=${t} />`) : null}`;
  };
  return html`
    <div class="row" style="margin-bottom:6px"><a href="#overview">← Обзор</a><span class="grow"></span><${GoalStatus} g=${g} /></div>
    <h1>🎯 ${g.title}</h1>
    <div class="row small" style="margin-bottom:12px"><${Chip} cls="ok">принято ${c.accepted} из ${c.total}<//><${Chip} cls=${c.blockers ? 'warn' : ''}>блокеров ${c.blockers}<//><${Chip} cls=${c.owner ? 'bad' : ''}>из них ждут тебя ${c.owner}<//><span class="muted">раскладка: ${layoutBy}</span></div>
    <div class="gw">
      <div class="gw-cap gw-start">Начало</div>
      ${W.tracks.length ? html`<div class="gw-tracks">${W.tracks.map((tr, i) => html`<div class="gw-track" key=${i}>${tr.title ? html`<div class="gw-title">${tr.title}</div>` : null}${tr.items.map((x, j) => html`<div key=${x.taskId ?? x.id ?? `${x.kind}${j}`}>${item(x)}</div>`)}</div>`)}</div>` : html`<${Empty}>К цели пока не привязана ни одна задача.<//>`}
      ${W.assembly.length ? html`<div class="gw-assembly"><div class="gw-title">Сборка</div>${W.assembly.map((x, i) => (x.kind === 'blocker' ? html`<${BlockerBox} key=${i} b=${x} />` : html`<div class="gw-asm" key=${x.taskId}><${TaskLine} t=${x} />${x.waits.length ? html`<div class="small muted">ждёт ${x.waits.join(', ')}</div>` : null}</div>`))}</div>` : null}
      <div class="gw-cap gw-goal"><div class="gw-title">Цель</div><b>${g.title}</b>${g.doneCriterion ? html`<div class="small pre">${g.doneCriterion}</div>` : null}${g.dueDate ? html`<div class="small muted">срок: ${dueText(g.dueDate)}</div>` : null}</div>
    </div>
    <p class="small muted" style="margin-top:10px">${Object.values(STATE).map(([i, n]) => `${i} ${n}`).join(' · ')}<br />${Object.values(BLOCKER).map(([i, n]) => `${i} ${n}`).join(' · ')}</p>`;
}

/** One short line per task. Its full title and description: on the first tap (a phone has no hover), then the link. */
function TaskLine({ t }) {
  const [open, setOpen] = useState(false);
  const [icon, name] = STATE[t.state];
  const info = [t.title, `${name}${t.assignee ? ` · ${t.assignee}` : ''}`, t.paused ? `Пауза: ${t.paused}${t.pause ? ` (с ${dayText(t.pause.since)}, пересмотр ${dueText(t.pause.reviewOn)})` : ''}` : '', t.description].filter(Boolean).join('\n');
  const line = html`<a class=${`gw-line gw-${t.state}`} href=${t.href} title=${info} onClick=${(e) => { if (!open) { e.preventDefault(); setOpen(true); } }}><span class="gw-icon" title=${name}>${icon}</span><span class="gw-label">${t.label}</span></a>`;
  if (!open) return line;
  return html`<div>${line}<div class="gw-pop small"><div class="pre">${info}</div><div class="row" style="margin-top:4px"><a href=${t.href}>Открыть задачу</a><button class="link" onClick=${() => setOpen(false)}>Скрыть</button></div></div></div>`;
}

/** What holds the work, with what the owner can do about it right here. */
function BlockerBox({ b }) {
  const [emoji, kind] = BLOCKER[b.type];
  const [editing, setEditing] = useState(false);
  const text = useDraft(b.text ?? ''); const reply = useDraft('');
  const body = [];
  if (b.type === 'decision') body.push(html`<div>${b.label}</div>`, b.note ? html`<div class="small muted">${b.note}</div>` : null, html`<a href=${b.href}>Открыть решение →</a>`);
  if (b.type === 'approval') body.push(html`<div>→ ${b.to}</div>`, html`<div class="quote">${b.text}</div>`,
    html`<div class="row"><${Act} cls="primary" path=${`/messages/${b.messageId}/approve`} body=${{}} ok="Отправлено">Одобрить<//><button onClick=${() => setEditing(!editing)}>Править</button>
      <${Act} cls="danger" path=${`/messages/${b.messageId}/reject`} body=${() => { const r = window.prompt('Почему отклоняешь? Агент получит причину'); return r && r.trim() ? { reason: r.trim() } : false; }} ok="Отклонено">Отклонить<//></div>`,
    editing ? html`<div data-form="open"><${TextArea} draft=${text} /><${Act} cls="primary" path=${`/messages/${b.messageId}/approve`} body=${() => ({ text: text.value })} ok="Отправлено">Отправить с правкой<//></div>` : null);
  if (b.type === 'reply') {
    body.push(html`<div><b>${b.who}</b>, с ${date(b.since)}</div>`, b.text ? html`<div class="quote">${b.text}</div>` : null, b.href ? html`<a href=${b.href}>Переписка →</a>` : null);
    // only the console's own stand-in channel can be answered from here; a real person answers in their channel
    if (b.canReply) body.push(html`<${TextArea} draft=${reply} placeholder=${`Ответ от имени: ${b.who}`} />`, html`<${Act} cls="primary" path="/sim/reply" body=${() => (reply.value.trim() ? { messageId: b.messageId, text: reply.value } : false)} ok="Ответ доставлен" then=${() => reply.reset('')}>Ответить<//>`);
  }
  if (b.type === 'blocked') body.push(html`<div>${b.note || 'причина не указана'}</div>`);
  if (b.type === 'gap') body.push(html`<div>${b.label}</div>`, html`<div class="small">Не хватает: ${b.needed}</div>`, html`<${Act} path=${`/gaps/${b.gapId}/close`} body=${() => { const n = window.prompt('Что добавлено? Агенты это прочитают (можно пусто)'); return n === null ? false : { note: n.trim() || undefined }; }} ok="Закрыто">Добавил, закрыть<//>`);
  if (b.type === 'external') body.push(html`<div class="gw-ext"><b>${b.who}</b>: ${b.label}</div>`, b.note ? html`<div class="small muted">${b.note}</div>` : null);
  return html`<${Card} k=${`blk:${b.type}:${b.messageId ?? b.decisionId ?? b.gapId ?? b.id ?? b.label}`} value=${b} cls=${`gw-blk gw-b-${b.type}${b.owner ? ' gw-owner' : ''}${b.done ? ' gw-done' : ''}`} render=${() => html`
    <div class="gw-blk-head"><span aria-hidden="true">${emoji}</span> ${b.type === 'external' && b.done ? 'сделано' : b.type === 'decision' && !b.owner ? 'ждёт решения' : kind}${b.owner ? html`<${Chip} cls="bad">ждёт тебя<//>` : null}</div>${body}`} />`;
}

// ------------------------------------------------------------------ decisions
function deciderName(d, who) {
  if (!who) return '—';
  if (who.kind === 'self') return `сам ${agent(d.agentId)?.alias ?? 'агент'}`;
  if (who.kind === 'agent') return agentName(who.id);
  if (who.kind === 'persona') return persona(who.id)?.name ?? who.id;
  return 'владелец';
}
const optionLabel = (d, key) => { const o = d.options.find((x) => x.key === key); return o ? `${o.key}: ${o.label}` : key; };
const modeOf = (d) => (d.postponedAt && (d.status === 'candidate' || d.status === 'awaiting') ? 'postponed' : d.status === 'candidate' ? 'classify' : d.status === 'awaiting' ? 'await' : d.status === 'resolved' && d.needsReview && !d.reviewed ? 'review' : 'history');
const reviewOpen = new Set();   // decisions taken without the owner that he unfolded: they stay open across refreshes

function Decisions() {
  const open = useQuery(pq('/decisions', 'section=open'), { kinds: ['decision', 'task', 'meta'], match: inProject(P) });
  const items = open.data?.items;
  if (!items) return html`<h1>Решения</h1><${Loading} />`;
  const cand = items.filter((d) => modeOf(d) === 'classify'); const awaiting = items.filter((d) => modeOf(d) === 'await'); const review = items.filter((d) => modeOf(d) === 'review'); const later = items.filter((d) => modeOf(d) === 'postponed');
  return html`<h1>Решения</h1>
    <${Section} title="Классифицировать" count=${cand.length}><${DecisionList} items=${cand} mode="classify" empty="Новых кандидатов нет." /><//>
    <${Section} title="Ждут решающего" count=${awaiting.length}><${DecisionList} items=${awaiting} mode="await" empty="Нет." /><//>
    <${Section} title="Приняты без тебя, посмотри" count=${review.length}><${DecisionList} items=${review} mode="review" empty="Нет." /><//>
    ${later.length ? html`<${Section} title="Отложено" count=${later.length}><p class="muted small">Ты отложил их на потом: они не в «ждёт тебя», агенты не торопят. Задачи, которые от них зависят, ждут.</p><${DecisionList} items=${later} mode="postponed" /><//>` : null}
    <${Paged} title="История" url=${pq('/decisions', 'section=history')} kinds=${['decision']} entity=${DECISION} empty="Пока пусто." render=${(d) => html`<${DecisionBody} d=${d} mode="history" />`} />`;
}
const DECISION = { kind: 'decision', url: (id) => `/decisions/${id}` };
/** Decisions of a section: each read again by itself when it changes; a card keeps the mode of its section until it leaves it. */
function DecisionList({ items, mode, empty }) {
  return html`<${Cards} items=${items} empty=${empty} entity=${DECISION} cls=${mode === 'history' ? 'card' : 'card attn'} render=${(d) => html`<${DecisionBody} d=${d} mode=${mode} />`} />`;
}

function DecisionBody({ d, mode, expanded }) {
  const a = agent(d.agentId);
  const head = html`<div class="row top"><div class="grow"><h3>${d.title}</h3><div class="small muted">${agentName(d.agentId)}${d.taskTitle ? ` · задача «${d.taskTitle}»` : ''} · ${date(d.createdAt)}</div></div>
    <${Chip}>${M.classes[d.klass]}<//><${Chip} cls=${d.reversible ? '' : 'bad'}>${d.reversible ? 'обратимое' : 'необратимое'}<//>${d.bySubstitute ? html`<${Chip} cls="warn">решила ИИ-подмена<//>` : null}${d.classifiedBy === 'autonomy' ? html`<${Chip} cls="acc">автономно<//>` : null}</div>`;
  const options = html`<div class="options">${d.options.map((o) => html`<div key=${o.key} class=${`option ${d.chosen === o.key ? 'chosen' : d.recommendation === o.key && !d.chosen ? 'rec' : ''}`}><b>${o.key}</b>${o.label}${d.recommendation === o.key ? html`<${Chip} cls="acc" style="margin-left:8px">рекомендация агента<//>` : null}${d.chosen === o.key ? html`<${Chip} cls="ok" style="margin-left:8px">выбрано<//>` : null}${o.consequences ? html`<div class="small muted">${o.consequences}</div>` : null}</div>`)}</div>`;
  const self = html`<div class="small"><b>Самооценка агента: </b>важность ${IMPORTANCE_RU[d.importance]}, уверенность ${pct(d.confidence)}. Считает решение ${d.proposedPivotal ? 'разворотным' : 'рядовым'}, решать должен: ${deciderName(d, d.proposedDecider)}.</div>`;
  const body = html`${head}${d.context ? html`<p class="pre" style="margin-top:8px">${d.context}</p>` : null}${options}${d.rationale ? html`<p class="small"><b>Обоснование: </b>${d.rationale}</p>` : null}${self}`;
  if (mode === 'history') {
    const by = d.resolvedBy === 'owner' ? 'владелец' : d.resolvedBy?.startsWith('persona:') ? persona(d.resolvedBy.slice(8))?.name : d.resolvedBy?.startsWith('agent:') ? agent(d.resolvedBy.slice(6))?.alias : '—';
    return html`<details open=${expanded}><summary>${d.title} → ${d.status === 'cancelled' ? 'отменено' : optionLabel(d, d.chosen)}<span class="muted small"> · решил ${by}</span></summary>
      ${body}${d.chosenComment ? html`<p class="small"><b>Комментарий: </b>${d.chosenComment}</p>` : null}<${Reinforcement} d=${d} />${d.status === 'resolved' ? html`<${OverrideForm} d=${d} title="Изменить решение" />` : null}</details>`;
  }
  if (mode === 'review') {
    // agreeing and handing the whole class over: what the agent's role decides of this class here, it decides without review from now on
    const r = a ? role(a.roleId) : null; const level = d.roleLevel ?? 1; const cls = M.classes[d.klass];
    const sample = d.classifiedBy === 'autonomy' && level >= 3 && a ? html`<span class="muted small">Выборочная проверка: ${a.alias} уже решает «${cls}» без тебя, на проверку приходит примерно каждое пятое такое решение.</span>` : null;
    const handOver = d.classifiedBy === 'autonomy' && d.reversible && r && level < 3 ? html`<${Act} title=${`Ступень 3 для роли «${r.title}» и класса «${cls}» в этом проекте: решает сам, тебе приходит только случайная выборка. Вернуть можно на странице «Автономия». Необратимые решения по-прежнему идут к тебе.`}
      path=${`/decisions/${d.id}/review`} body=${{ ok: true }} confirm=${`Дальше решения класса «${cls}» роль «${r.title}» (${a.alias}) принимает без твоей проверки. Согласен?`}
      then=${() => act('POST', '/autonomy', { roleId: r.id, klass: d.klass, level: 3, projectId: P }).then(() => toast(`«${cls}»: ${a.alias} решает без проверки`))}>Согласен, дальше «${cls}» ${a.alias} решает без проверки<//>` : null;
    // folded to its title: most of these the owner does not read; opened, it stays open across refreshes
    return html`<details class="attn-in" open=${expanded || reviewOpen.has(d.id)} onToggle=${(e) => { if (e.currentTarget.open) reviewOpen.add(d.id); else reviewOpen.delete(d.id); }}>
      <summary><b>${d.title}</b> → ${optionLabel(d, d.chosen)}<span class="muted small"> · ${agentName(d.agentId)} · ${date(d.createdAt)}</span></summary>
      ${body}<div class="row" style="margin-top:10px"><${Act} cls="primary" path=${`/decisions/${d.id}/review`} body=${{ ok: true }} ok="Отмечено">Согласен<//>${handOver}<span class="muted small">или измени:</span></div>${sample}<${OverrideForm} d=${d} title="Изменить решение" /></details>`;
  }
  if (mode === 'await') {
    const mine = d.decider?.kind === 'owner';
    return html`${body}<p style="margin-top:8px"><b>Решает: </b>${deciderName(d, d.decider)}${d.pivotal ? html`<${Chip} cls="warn" style="margin-left:8px">разворотное<//>` : null}</p><${OverrideForm} d=${d} title=${mine ? 'Принять решение' : 'Решить самому, не дожидаясь'} />
      <div class="row" style="margin-top:8px">${mine ? html`<${Postpone} d=${d} />` : null}<${Withdraw} d=${d} /></div>`;
  }
  if (mode === 'postponed') {
    return html`${body}<p style="margin-top:8px"><${Chip} cls="warn">отложено ${date(d.postponedAt)}<//></p>
      <div class="row" style="margin-top:8px"><${Act} cls="primary" path=${`/decisions/${d.id}/resume`} ok="Вернул в «ждёт тебя»">Вернуться к решению<//><${Withdraw} d=${d} /></div>
      ${d.status === 'awaiting' ? html`<${OverrideForm} d=${d} title="Принять решение" />` : null}`;
  }
  return html`${body}<${Classify} d=${d} />`;
}

function Classify({ d }) {
  const a = agent(d.agentId);
  const init = d.proposedDecider.kind === 'self' || d.proposedDecider.kind === 'owner' ? d.proposedDecider.kind : `${d.proposedDecider.kind}:${d.proposedDecider.id}`;
  const [pivotal, setPivotal] = useState(d.proposedPivotal); const [who, setWho] = useState(init || 'owner'); const [klass, setKlass] = useState(d.klass); const [chosen, setChosen2] = useState(d.recommendation);
  const comment = useDraft(''); const note = useDraft('');
  const touched = pivotal !== d.proposedPivotal || who !== (init || 'owner') || klass !== d.klass || chosen !== d.recommendation;
  const parse = () => (who.includes(':') ? { kind: who.split(':')[0], id: who.split(':')[1] } : { kind: who });
  return html`<div data-dirty=${touched ? '1' : null}>
    ${d.precedents?.length ? html`<p class="small"><b>Похожие решения раньше: </b>${d.precedents.map((p) => `«${p.title}» → ${p.label}`).join('; ')}</p>` : null}
    <div class="row" style="margin-top:10px">${d.proposedDecider.kind !== 'owner' ? html`<${Act} cls="primary" path=${`/decisions/${d.id}/classify`} body=${{ pivotal: d.proposedPivotal, decider: d.proposedDecider }} ok="Классифицировано">Согласен с оценкой агента<//>` : null}
      <span class="muted small">${d.proposedDecider.kind !== 'owner' ? 'или поправь:' : 'Агент считает, что решать тебе:'}</span></div>
    <div class="row" style="margin-top:8px"><label class="inline"><input type="checkbox" checked=${pivotal} onChange=${(e) => setPivotal(e.currentTarget.checked)} />разворотное</label>
      Решает:<select value=${who} onChange=${(e) => setWho(e.currentTarget.value)}><option value="self">сам ${a?.alias}</option>${M.agents.filter((x) => x.id !== d.agentId && role(x.roleId)?.canDecide.includes(d.klass)).map((x) => html`<option key=${x.id} value=${`agent:${x.id}`}>${agentName(x.id)}</option>`)}${M.personas.filter((p) => !p.isOwner).map((p) => html`<option key=${p.id} value=${`persona:${p.id}`}>${p.name}${p.title ? ` (${p.title})` : ''}</option>`)}<option value="owner">я сам</option></select>
      Класс:<select value=${klass} onChange=${(e) => setKlass(e.currentTarget.value)}>${Object.entries(M.classes).map(([k, v]) => html`<option key=${k} value=${k}>${v}</option>`)}</select></div>
    ${who === 'owner' ? html`<div><${Field} label="Твой выбор"><select value=${chosen} onChange=${(e) => setChosen2(e.currentTarget.value)}>${d.options.map((o) => html`<option key=${o.key} value=${o.key}>${o.key}: ${o.label}</option>`)}</select><//><${TextInput} wide draft=${comment} placeholder="Комментарий к решению (агент его получит)" /></div>` : null}
    <${TextInput} wide draft=${note} placeholder="Заметка о самооценке агента (необязательно)" />
    <div class="row" style="margin-top:8px"><${Act} path=${`/decisions/${d.id}/classify`} body=${() => ({ pivotal, decider: parse(), klass, note: note.value || undefined, chosen: who === 'owner' ? chosen : undefined, comment: who === 'owner' ? comment.value || undefined : undefined })} ok="Классифицировано">Классифицировать так<//>
      <${Postpone} d=${d} /><${Withdraw} d=${d} /></div></div>`;
}

/** Not now: the decision waits aside, out of «waiting for you»; the agent is told the owner will come back to it. */
const Postpone = ({ d }) => html`<${Act} path=${`/decisions/${d.id}/postpone`} ok="Отложено" title="Убрать из «ждёт тебя» до тех пор, пока не вернёшься к нему. Агент узнает, что ты вернёшься позже, и не будет торопить.">Отложить<//>`;
/** The question is off: no decision will be taken; the agent is told and goes on without it. */
const Withdraw = ({ d }) => html`<${Act} cls="danger" path=${`/decisions/${d.id}/cancel`} body=${{ reason: 'владелец снял вопрос' }} ok="Снято"
  confirm=${`Снять вопрос «${d.title}»? Решения по нему не будет, агент продолжит без него.`}>Снять вопрос<//>`;

function OverrideForm({ d, title }) {
  const [chosen, setChosenKey] = useState(d.chosen || d.recommendation); const comment = useDraft('');
  return html`<div class="row" style="margin-top:8px" data-dirty=${chosen !== (d.chosen || d.recommendation) ? '1' : null}><select value=${chosen} onChange=${(e) => setChosenKey(e.currentTarget.value)}>${d.options.map((o) => html`<option key=${o.key} value=${o.key}>${o.key}: ${o.label}</option>`)}</select>
    <div class="grow"><${TextInput} wide draft=${comment} placeholder="Комментарий (агент его получит)" /></div>
    <${Act} path=${`/decisions/${d.id}/override`} body=${() => ({ chosen, comment: comment.value || undefined })} ok="Решение записано" then=${() => comment.reset('')}>${title}<//></div>`;
}

function Reinforcement({ d }) {
  const r = d.reinforcement || {}; const bits = [];
  if (r.pivotalMatch != null) bits.push(r.pivotalMatch && r.deciderMatch && r.classMatch ? 'самооценка совпала с твоей' : 'самооценка не совпала с твоей');
  if (r.recommendationMatch != null) bits.push(r.recommendationMatch ? 'рекомендация принята' : 'выбрано не то, что рекомендовал агент');
  if (r.overridden) bits.push('ты изменил решение');
  if (r.ownerNote) bits.push(`заметка: ${r.ownerNote}`);
  return bits.length ? html`<p class="small muted">Подкрепление: ${bits.join('; ')}.</p>` : null;
}

function DecisionPage({ arg }) {
  const q = useQuery(`/decisions/${encodeURIComponent(arg)}`, { kinds: ['decision'], match: (it) => it.id === arg || !it.id });
  if (q.error?.status === 404) return html`<h1>Решение</h1><${Empty}>Такого решения нет.<//>`;
  if (!q.data) return html`<h1>Решение</h1><${Loading} />`;
  const d = q.data;
  return html`<h1>Решение</h1><${Card} k=${d.id} value=${d} cls=${`card ${modeOf(d) === 'history' ? '' : 'attn'}`} render=${(x) => html`<${DecisionBody} d=${x} mode=${modeOf(x)} expanded=${true} />`} />`;
}

/**
 * A list read in pages, newest first: the first page follows the changes, the older ones the owner asked for stay
 * as they were. `render` draws an item's card.
 */
function Paged({ title, url, kinds, empty, render: draw, cls = 'card', entity }) {
  const first = useQuery(url, { kinds, match: (it, d) => inProject(P)(it) && (!it.id || !d?.items?.some((x) => x.id === it.id) || !entity) });
  const [older, setOlder] = useState({ items: [], next: undefined });
  const [busy, setBusy] = useState(false);
  useEffect(() => { setOlder({ items: [], next: undefined }); }, [url]);
  const data = first.data;
  if (!data) return html`<${Section} title=${title}><${Loading} /><//>`;
  const seen = new Set(data.items.map((x) => x.id));
  const items = [...data.items, ...older.items.filter((x) => !seen.has(x.id))];
  const next = older.next === undefined ? data.next : older.next;
  const more = async () => { setBusy(true); try { const r = await get(`${url}&cursor=${encodeURIComponent(next)}`); setOlder((o) => ({ items: [...o.items, ...r.items], next: r.next })); } finally { setBusy(false); } };
  return html`<${Section} title=${title} count=${data.total}>
    <${Cards} items=${items} cls=${cls} empty=${empty} entity=${entity} render=${draw} />
    ${next ? html`<button class="more" disabled=${busy} onClick=${more}>${busy ? 'Загружаю…' : `Показать ещё (показано ${items.length} из ${data.total})`}</button>` : null}<//>`;
}

// ------------------------------------------------------------------ messages
function MsgHead({ m }) {
  const a = agent(m.agentId)?.alias ?? '';
  const who = m.kind === 'read' ? (m.direction === 'in' ? `Slack → ${a}` : `${a} → Slack`) : m.direction === 'in' ? `${m.author || persona(m.personaId)?.name || ''} → ${a}` : m.action?.type === 'thread_reply' ? `${a} → тред в канале ${m.action.conversation}` : m.action?.type === 'review_mark' || m.action?.type === 'review_request' ? `${a} → канал ревью` : m.action ? `${a} → трекер ${m.action.key}` : `${a} → ${persona(m.personaId)?.name ?? ''}`;
  return html`<div class="row" style="margin-bottom:6px"><b>${who}</b><${Chip}>${KIND_RU[m.kind]}<//><${Chip} cls=${m.status === 'sent' || m.status === 'received' ? 'ok' : m.status === 'blocked' || m.status === 'rejected' ? 'bad' : 'warn'}>${MSG_RU[m.status]}<//>${m.edited ? html`<${Chip} cls="acc">с твоими правками<//>` : null}${m.attachment ? html`<${Chip} title=${m.attachment.path}>📎 ${fileLabel(m.attachment)}<//>` : null}${m.decisionId ? html`<${Chip}>по решению<//>` : null}${m.threadId && m.kind !== 'read' ? html`<a class="small" href=${`#thread/${m.threadId}`}>переписка</a>` : null}<span class="muted small">${date(m.sentAt || m.createdAt)}</span></div>`;
}
/** A file going out with a message, as the owner judges it: its name and size. */
const fileLabel = (a) => `${a.path.split('/').pop()} (${Math.max(1, Math.round(a.size / 1024))} КБ)`;
/** A message's text as the list has it: its beginning, with the rest a tap away. */
function MsgText({ m, cls = '' }) {
  const [full, setFull] = useState(null);
  // counted in characters, as the server counts `length`; a cut text ends in «…»
  const more = m.length > [...m.text.replace(/…$/, '')].length;
  const load = async () => { if (m.full) { const r = await fetch(m.full); setFull(await r.text()); } else { const d = await get(`/messages/${m.id}`); setFull(d.finalText || d.draftText); } };
  return html`<div class=${`quote ${cls}`}>${full ?? m.text}</div>${more && full == null ? html`<button class="link small" onClick=${load}>Показать целиком (${m.length} знаков)</button>` : null}`;
}

function Messages() {
  const contacts = useQuery(pq('/messages', 'section=contacts'), { kinds: ['message', 'agent'], match: inProject(P) });
  // a message that stops waiting (approved in Telegram, say) leaves the list: any change of a message reads it again
  const pending = useQuery(pq('/messages', 'section=pending&limit=100'), { kinds: ['message'], match: inProject(P), throttle: 500 });
  const stats = useQuery(pq('/messages/stats'), { kinds: ['message'], match: (it) => !it.id, throttle: 2000 });
  const pend = (pending.data?.items ?? []);
  return html`<h1>Сообщения</h1>
    <${Section} title="Запросы контактов" count=${contacts.data?.items.length}>${!contacts.data ? html`<${Loading} />` : html`<${Cards} items=${contacts.data.items} cls="card attn" empty="Нет." render=${(c) => html`<div class="row">
      <div class="grow"><b>${agentName(c.agentId)}</b> хочет писать: <b>${persona(c.personaId)?.name}</b><span class="muted"> (${persona(c.personaId)?.title || 'без должности'})</span></div>
      <${Act} cls="primary" path="/contacts" body=${{ agentId: c.agentId, personaId: c.personaId, status: 'approved' }} ok="Контакт утверждён">Утвердить<//>
      <${Act} cls="danger" path="/contacts" body=${{ agentId: c.agentId, personaId: c.personaId, status: 'denied' }} ok="Контакт отклонён">Отклонить<//></div>`} />`}<//>
    <${Section} title="Ждут одобрения" count=${pending.data?.total}>${!pending.data ? html`<${Loading} />` : html`<${Cards} items=${pend} cls="card attn" empty="Нет." entity=${MESSAGE} render=${(m) => (m.status === 'pending_approval' ? html`<${ApprovalCard} m=${m} />` : html`<${MsgHead} m=${m} /><div class="muted small">Уже не ждёт одобрения.</div>`)} />`}<//>
    <${Paged} title="Остановлены или отклонены" url=${pq('/messages', 'section=blocked')} kinds=${['message']} empty="Нет." render=${(m) => html`<${MsgHead} m=${m} /><${MsgText} m=${m} />${m.violations?.length ? html`<div class="chip bad">${m.violations.join('; ')}</div>` : null}${m.rejectReason ? html`<div class="chip bad">Причина: ${m.rejectReason}</div>` : null}`} />
    <${Paged} title="Переписка" url=${pq('/messages', 'section=correspondence')} kinds=${['message']} empty="Пока пусто." render=${(m) => html`<${MsgHead} m=${m} /><${MsgText} m=${m} cls=${m.direction === 'in' ? 'in' : ''} />`} />
    <${Section} title="Когда нужно твоё одобрение">${stats.data ? html`<${ApprovalRules} stats=${stats.data} />` : html`<${Loading} />`}<//>`;
}
function ApprovalRules({ stats }) {
  return html`<div class="card scroll"><table><tbody><tr><th>Вид сообщения</th><th>Отправлено</th><th>Без твоих правок</th><th>Одобрение</th></tr>
    ${Object.keys(KIND_RU).map((k) => { const st = stats.stats.find((x) => x.kind === k); const rule = stats.rules.find((r) => r.kind === k && r.personaId === '*'); const req = rule ? rule.requireApproval : k !== 'read';
      return html`<tr key=${k}><td>${KIND_RU[k]}</td><td>${st?.sent ?? 0}</td><td>${pct(st?.unedited)}</td><td><label class="inline"><input type="checkbox" checked=${req} onChange=${(e) => act('POST', '/approval-rules', { kind: k, requireApproval: e.currentTarget.checked }).catch(() => {})} />обязательно</label></td></tr>`; })}</tbody></table></div>`;
}
/** A message waiting for the owner is read again by itself; once it is not waiting any more (approved in Telegram) it leaves the list. */
const MESSAGE = { kind: 'message', url: (id) => `/messages/${id}` };
function ApprovalCard({ m }) {
  const text = useDraft(m.draftText ?? m.text); const lesson = useDraft(''); const reason = useDraft('');
  const [scope, setScope] = useState('');
  const a = agent(m.agentId); const prefix = `[${a?.alias} · ${role(a?.roleId)?.title}] `;
  useEffect(() => { if (text.dirty && !scope && m.personaId) setScope('persona'); }, [text.dirty]);
  return html`<${MsgHead} m=${m} /><div class="small muted">Уйдёт от твоего имени с префиксом: ${prefix}</div>
    ${m.attachment ? html`<div class="small" style="margin:4px 0">📎 С этим текстом уйдёт файл <b>${fileLabel(m.attachment)}</b> <span class="muted">${m.attachment.path}</span></div>` : null}
    ${m.replyToExternal ? html`<div class="small" style="margin:4px 0">↩ ответом на сообщение <b>${m.replyToExternal}</b></div>` : null}
    <${TextArea} draft=${text} sizeKey=${`approve:${m.id}`} />
    <div class="row" style="margin-top:8px"><select value=${scope} onChange=${(e) => setScope(e.currentTarget.value)}><option value="">не сохранять урок</option>${m.personaId ? html`<option value="persona">урок для адресата: ${persona(m.personaId)?.name}</option>` : null}<option value="role">урок для роли: ${role(a?.roleId)?.title}</option><option value="all">урок для всех сообщений</option></select>
      <div class="grow"><${TextInput} wide draft=${lesson} placeholder="Правило словами (необязательно): что агент должен делать иначе" /></div></div>
    <div class="row" style="margin-top:8px"><${Act} cls="primary" path=${`/messages/${m.id}/approve`} body=${() => ({ text: text.value, lesson: scope ? { scope, text: lesson.value || undefined } : undefined })} ok="Отправлено" then=${() => { text.reset(text.value); lesson.reset(''); }}>Одобрить и отправить<//>
      <div class="grow"><${TextInput} wide draft=${reason} placeholder="Причина отклонения" /></div>
      <${Act} cls="danger" path=${`/messages/${m.id}/reject`} body=${() => { if (!reason.value.trim()) { toast('Напиши причину: агент её получит'); return false; } return { reason: reason.value, lessonScope: scope || undefined }; }} ok="Отклонено" then=${() => reason.reset('')}>Отклонить<//></div>`;
}

function ThreadPage({ arg }) {
  const q = useQuery(pq(`/threads/${encodeURIComponent(arg)}`), { kinds: ['message'], match: inProject(P) });
  if (!q.data) return html`<h1>Переписка</h1><${Loading} />`;
  return html`<h1>Переписка</h1><${Cards} items=${q.data.messages} empty="В этом проекте такой переписки нет." render=${(m) => html`<${MsgHead} m=${m} /><${MsgText} m=${m} cls=${m.direction === 'in' ? 'in' : ''} />`} />`;
}

// ------------------------------------------------------------------ tasks
function useTasks() { return useQuery(pq('/tasks'), { kinds: ['task', 'goal', 'checkpoint', 'agent'], match: inProject(P), throttle: 500 }); }

function Tasks({ summary }) {
  const q = useTasks();
  const packages = useQuery(pq('/packages'), { kinds: ['meta', 'task'], match: (it) => inProject(P)(it) && (it.kind === 'meta' || !it.id), throttle: 1000 });
  const f = { title: useDraft(''), desc: useDraft('') }; const [open, setOpen] = useState(false);
  const goals = summary?.goals ?? [];
  if (!q.data) return html`<h1>Задачи</h1><${Loading} />`;
  const T = q.data.tasks; const byId = new Map(T.map((t) => [t.id, t]));
  const roots = T.filter((t) => !t.parentId || !byId.has(t.parentId));
  return html`<h1>Задачи</h1>
    <${Pauses} titleOf=${(id) => byId.get(id)?.title ?? id} />
    ${roots.length ? roots.map((t) => html`<${TaskNode} key=${t.id} t=${t} all=${T} cps=${q.data.checkpoints} goals=${goals} />`) : html`<${Empty}>Задач пока нет.<//>`}
    <details onToggle=${(e) => setOpen(e.currentTarget.open)} data-form=${open ? 'open' : null}><summary>Добавить задачу самому</summary><div class="card">
      <${Field} label="Заголовок"><${TextInput} wide draft=${f.title} placeholder="Заголовок" /><//><${Field} label="Описание"><${TextArea} draft=${f.desc} placeholder="Описание" /><//>
      <div class="row" style="margin-top:10px"><${Act} cls="primary" path="/tasks" body=${() => ({ projectId: P, title: f.title.value, description: f.desc.value })} ok="Задача создана" then=${() => { f.title.reset(''); f.desc.reset(''); }}>Создать<//></div></div></details>
    <${Section} title="Цели" count=${goals.length}>${goals.map((g) => html`<div class="card row" key=${g.id}><a class="grow" href=${`#goal/${g.id}`}>🎯 ${g.title}</a>${g.dueDate ? html`<span class="muted small">срок: ${dueText(g.dueDate)}</span>` : null}<${Chip}>принято ${g.counts?.accepted ?? 0} из ${g.counts?.total ?? 0}<//><${GoalStatus} g=${g} /></div>`)}<${GoalForm} /><//>
    <${Section} title="Пакеты для тестировщиков" count=${packages.data?.packages.length}>${(packages.data?.packages ?? []).length ? packages.data.packages.map((p) => html`<div class="card" key=${p.id}><b>${p.title}</b> <${Chip} cls=${p.status === 'passed' ? 'ok' : p.status === 'failed' ? 'bad' : 'warn'}>${{ open: 'собирается', sent: 'у тестировщиков', passed: 'принят', failed: 'найдены дефекты' }[p.status]}<//><div class="small muted">${p.taskIds.map((id) => byId.get(id)?.title ?? id).join(' · ')}</div>${p.notes ? html`<div class="pre small">${p.notes}</div>` : null}</div>`) : html`<${Empty}>Нет.<//>`}<//>`;
}

// ------------------------------------------------------------------ the owner's pauses
const PAUSE_BY = (by) => (by === 'owner' ? 'владелец' : by === 'system' ? 'система' : by.startsWith('agent:') ? (M.agents.find((a) => a.id === by.slice(6))?.alias ?? 'агент') : by);
const PAUSE_SOURCE = { owner: 'дату назвал ты', default: 'через 7 дней', sprint: 'к концу спринта тикета', migration: 'перенесена со старой паузы' };

/**
 * The owner's pauses of the project: those due for review first, each with "lift" and "extend to a date"; a ticket of
 * the tracker can be paused here too. On the review day the same list comes to the chat, without any agent.
 */
function Pauses({ titleOf }) {
  const q = useQuery(pq('/pauses'), { kinds: ['meta', 'task'], match: (it) => inProject(P)(it) && (it.kind === 'task' || it.id === 'pauses' || it.id === 'pause.review_at'), throttle: 500 });
  const f = { key: useDraft(''), reason: useDraft(''), on: useDraft('') }; const [open, setOpen] = useState(false);
  if (!q.data) return null;
  const list = q.data.pauses; const due = list.filter((x) => x.due).length;
  return html`<${Section} title=${due ? `Паузы · на пересмотр ${due}` : 'Паузы'} count=${list.length}>
    ${list.length ? html`<${Cards} items=${list} render=${(x) => html`<${PauseCard} x=${x} today=${q.data.today} titleOf=${titleOf} />`} />` : html`<${Empty}>Пауз нет.<//>`}
    <details onToggle=${(e) => setOpen(e.currentTarget.open)} data-form=${open ? 'open' : null}><summary>Тикет трекера на паузу</summary><div class="card">
      <div class="small muted">Все задачи проекта с этим ключом встают на паузу: их не запускают и о них не напоминают. Без даты пересмотр через 7 дней или к концу активного спринта тикета, что раньше.</div>
      <div class="row" style="margin-top:6px"><${TextInput} draft=${f.key} placeholder="Ключ, например DEMO-1" /><input type="date" min=${q.data.today} value=${f.on.value} onInput=${(e) => f.on.set(e.currentTarget.value)} title="Дата пересмотра (необязательно)" /></div>
      <${Field} label="Причина"><${TextInput} wide draft=${f.reason} placeholder="Почему ждём" /><//>
      <div class="row" style="margin-top:10px"><${Act} cls="primary" path="/pauses" body=${() => (f.key.value.trim() && f.reason.value.trim() ? { projectId: P, trackerKey: f.key.value.trim(), reason: f.reason.value.trim(), reviewOn: f.on.value || null } : false)} ok="Тикет на паузе" then=${() => { f.key.reset(''); f.reason.reset(''); f.on.reset(''); }}>Поставить на паузу<//></div></div></details>
    <${PauseReviewAt} at=${q.data.reviewAt} />
  <//>`;
}
function PauseCard({ x, today, titleOf }) {
  const [on, setOn] = useState('');
  const target = x.target.kind === 'task' ? html`<a href=${`#task/${x.target.taskId}`}>«${x.target.title}»</a>${x.target.externalKey ? html` <${Chip} cls="acc">${x.target.externalKey}<//>` : null}`
    : html`<span>Тикет <b>${x.target.key}</b></span>${x.target.taskIds.length ? html` <span class="small muted">задачи: ${x.target.taskIds.map(titleOf).join(', ')}</span>` : null}`;
  return html`<div class="row top"><div class="grow">${x.due ? html`<${Chip} cls="bad">на пересмотр<//> ` : null}⏸ ${target}
      <div class="small" style="margin-top:4px">Причина: ${x.reason}</div>
      <div class="small muted">На паузе с ${dayText(x.pausedAt)} (${PAUSE_BY(x.pausedBy)}) · пересмотр ${dueText(x.reviewOn)} (${PAUSE_SOURCE[x.reviewSource] ?? x.reviewSource})${x.extensions.length ? ` · продлевалась: ${x.extensions.length}` : ''}</div></div>
    <${Act} path=${`/pauses/${x.id}/lift`} body=${{}} ok="Пауза снята" confirm=${x.target.kind === 'ticket' ? `Снять паузу с тикета ${x.target.key}? Его задачи снова можно запускать.` : undefined}>Снять<//>
    <input type="date" min=${today} value=${on} onInput=${(e) => setOn(e.currentTarget.value)} title="Новая дата пересмотра" />
    <${Act} path=${`/pauses/${x.id}/extend`} body=${() => (on ? { reviewOn: on } : false)} ok="Пауза продлена" then=${() => setOn('')} disabled=${!on}>Продлить до<//></div>`;
}
/** When the owner gets the list of pauses due for review. */
function PauseReviewAt({ at }) {
  const t = useDraft(at ?? '10:00');
  return html`<div class="row small" style="margin-top:6px">Список пауз на пересмотр приходит в твой чат каждый день в <input type="time" value=${t.value} onInput=${(e) => t.set(e.currentTarget.value)} data-dirty=${t.dirty ? '1' : null} />
    <${Act} path="/pauses/review-at" body=${() => (/^\d\d:\d\d$/.test(t.value) ? { at: t.value } : false)} ok="Время сохранено">Сохранить<//><span class="muted">по времени сервера</span></div>`;
}

function TaskNode({ t, all, cps, goals }) {
  const kids = all.filter((x) => x.parentId === t.id);
  return html`<${Card} k=${t.id} value=${{ t, cps: cps.filter((c) => c.taskId === t.id), goals }} render=${(v) => html`<${TaskCard} t=${v.t} all=${all} cps=${v.cps} goals=${v.goals} />`} />
    ${kids.length ? html`<div class="tree">${kids.map((k) => html`<${TaskNode} key=${k.id} t=${k} all=${all} cps=${cps} goals=${goals} />`)}</div>` : null}`;
}
/** A task's description, read when the owner opens it: the list of tasks does not carry them. */
function TaskDescription({ id }) {
  const [text, setText] = useState(null);
  const onToggle = (e) => { if (e.currentTarget.open) get(`/tasks/${encodeURIComponent(id)}`).then((d) => setText(d.description ?? ''), () => setText(null)); };
  return html`<details onToggle=${onToggle}><summary>Описание</summary><div class="pre">${text ?? 'Загружается…'}</div></details>`;
}
function TaskCard({ t, all, cps, goals }) {
  const task = (id) => all.find((x) => x.id === id);
  const usable = goals.filter((g) => g.status !== 'dropped' || g.id === t.goalId); const goalOf = (id) => goals.find((g) => g.id === id);
  const inherited = !t.goalId && t.goal ? goalOf(t.goal) : null;
  const setStatus = (v) => { const note = v === 'obsolete' ? window.prompt('Почему задача неактуальна?') : undefined; if (v === 'obsolete' && !note) return; act('PATCH', `/tasks/${t.id}`, { status: v, note: note || undefined }).catch(() => {}); };
  return html`<div class="row top"><div class="grow"><b>${t.title}</b> <${Chip} cls=${STATUS_CHIP[t.status] || ''}>${STATUS_RU[t.status]}<//>
      ${t.status === 'open' && !t.ready ? html` <${Chip}>ждёт зависимости<//>` : null}${t.externalKey ? html` <${Chip} cls="acc">${t.externalKey}<//>` : null}${t.takenOver ? html` <${Chip} cls="warn">забрал владелец<//>` : null}${t.staleBase ? html` <${Chip} cls="bad">базовая ветка изменилась<//>` : null}${t.merged ? html` <${Chip} cls="ok">слита<//>` : null}
      ${t.pausedReason ? html` <${Chip} cls="warn" title=${t.pause ? `${t.pause.target === 'ticket' ? `Пауза тикета ${t.pause.key ?? ''}. ` : ''}На паузе с ${dayText(t.pause.since)}, пересмотр ${dueText(t.pause.reviewOn)}` : null}>⏸ пауза${t.pause?.target === 'ticket' ? ` тикета ${t.pause.key ?? ''}` : ''}: ${t.pausedReason}${t.pause ? ` · с ${dayText(t.pause.since)} · пересмотр ${dueText(t.pause.reviewOn)}` : ''}<//>` : null}${t.goal && goalOf(t.goal) ? html` <a class="chip acc" style="text-decoration:none" href=${`#goal/${t.goal}`}>🎯 ${goalOf(t.goal).title}</a>` : null}</div>
    <select value=${t.status} onChange=${(e) => setStatus(e.currentTarget.value)}>${Object.entries(STATUS_RU).map(([k, v]) => html`<option key=${k} value=${k}>${v}</option>`)}</select>
    <select value=${t.assigneeId ?? ''} onChange=${(e) => e.currentTarget.value && act('PATCH', `/tasks/${t.id}`, { assigneeId: e.currentTarget.value }).catch(() => {})}><option value="">${t.takenOver ? 'у владельца' : 'не назначена'}</option>${M.agents.map((a) => html`<option key=${a.id} value=${a.id}>${a.alias}</option>`)}</select>
    ${usable.length ? html`<select title="Цель, к которой ведёт задача" value=${t.goalId ?? ''} onChange=${(e) => act('PATCH', `/tasks/${t.id}`, { goalId: e.currentTarget.value || null }).then(() => toast('Изменено'), () => {})}><option value="">${inherited ? `цель родителя: ${inherited.title}` : 'без цели'}</option>${usable.map((g) => html`<option key=${g.id} value=${g.id}>🎯 ${g.title}</option>`)}</select>` : null}
    ${t.pausedReason ? html`<${Act} method="PATCH" path=${`/tasks/${t.id}`} body=${{ pausedReason: null }} ok="Пауза снята">Снять паузу<//>`
      : html`<${Act} method="PATCH" path=${`/tasks/${t.id}`} title="Твоя пауза: задачу не запускают и о ней не напоминают, пока ты её не снимешь" body=${() => { const r = window.prompt('Причина паузы (агенты её увидят)'); if (!r || !r.trim()) return false; const d = window.prompt('Дата пересмотра, ГГГГ-ММ-ДД (пусто: через 7 дней или к концу спринта тикета)', ''); if (d === null) return false; return { pausedReason: r.trim(), ...(d.trim() ? { pauseReviewOn: d.trim() } : {}) }; }} ok="Задача на паузе">Пауза<//>`}
    ${(t.executorRef || t.prUrl) && !t.merged && (t.status === 'verify' || t.status === 'done') ? html`<${Act} path=${`/tasks/${t.id}/land`} body=${{}} ok="Слито">Слить<//>` : null}
    ${!t.takenOver ? html`<${Act} method="PATCH" path=${`/tasks/${t.id}`} body=${{ takeOver: true }} ok="Задача у тебя">Забрать себе<//>` : null}</div>
    ${t.hasDescription ? html`<${TaskDescription} id=${t.id} />` : null}
    <div class="small muted" style="margin-top:6px">${[
      t.dependsOn.length ? `Зависит от: ${t.dependsOn.map((id) => task(id)?.title ?? id).join(', ')}` : null,
      t.intake ? `Входной контроль: ${t.intake.ready ? 'пройден' : `пробелов ${t.intake.gaps.length}`}${t.intake.gaps.length ? ` (${t.intake.gaps.map((g) => `${g.what}: ${g.resolution === 'self' ? 'сам' : 'нужен человек'}`).join('; ')})` : ''}` : null,
      t.executorRef ? `Исполнитель: ${t.executorRef}, ${t.executorStatus}${t.branch ? `, ветка ${t.branch}` : ''}` : null,
      t.baseTaskId ? `Начата от ветки задачи: ${task(t.baseTaskId)?.title ?? t.baseTaskId}` : null, cps.length ? `Чекпоинт у техлида: ${cps.map((c) => c.title).join(', ')}` : null, t.obsoleteReason ? `Неактуальна: ${t.obsoleteReason}` : null,
    ].filter(Boolean).map((line, i) => html`<div key=${i}>${line}</div>`)}${t.prUrl ? html`<div><a href=${t.prUrl} target="_blank" rel="noopener">${t.prUrl}</a></div>` : null}</div>`;
}

function TaskPage({ arg, summary }) {
  const q = useTasks();
  if (!q.data) return html`<h1>Задача</h1><${Loading} />`;
  const t = q.data.tasks.find((x) => x.id === arg);
  if (!t) return html`<h1>Задача</h1><${Empty}>В этом проекте такой задачи нет.<//>`;
  return html`${t.goal ? html`<a href=${`#goal/${t.goal}`}>← К цели</a>` : null}<h1>Задача</h1><${TaskNode} t=${t} all=${q.data.tasks} cps=${q.data.checkpoints} goals=${summary?.goals ?? []} />`;
}

// ------------------------------------------------------------------ team
function Team() {
  const agents = useQuery(pq('/agents'), { kinds: ['agent'], match: inProject(P), throttle: 1000 });
  const schedules = useQuery(pq('/schedules'), { kinds: ['meta', 'agent'], match: (it) => inProject(P)(it) && (it.kind === 'meta' || !it.id), throttle: 1000 });
  const A = agents.data?.agents;
  const tree = (boss, depth) => (A ?? []).filter((a) => (a.reportsTo || null) === boss).map((a) => html`<${Card} key=${a.id} k=${a.id} value=${a} cls="card" render=${(x) => html`<${AgentCard} a=${x} depth=${depth} />`} />${tree(a.id, depth + 1)}`);
  const [o1, s1] = useState(false); const [o2, s2] = useState(false); const [o3, s3] = useState(false); const [o4, s4] = useState(false);
  return html`<h1>Команда</h1>
    <${Section} title="Агенты" count=${A?.length}><p class="muted small">Вложенность показывает подчинение. Наверху владелец.</p>${A ? tree(null, 0) : html`<${Loading} />`}<//>
    <details onToggle=${(e) => s1(e.currentTarget.open)} data-form=${o1 ? 'open' : null}><summary>Добавить агента</summary><${AgentForm} /></details>
    <${Section} title="Роли" count=${M.roles.length}><p class="muted small">Роль общая для всех проектов: её текст и память получает каждый агент этой роли.</p>${M.roles.map((r) => html`<${Card} key=${r.id} k=${r.id} value=${r} render=${(x) => html`<${RoleCard} r=${x} />`} />`)}
      <details onToggle=${(e) => s2(e.currentTarget.open)} data-form=${o2 ? 'open' : null}><summary>Добавить роль</summary><${RoleForm} /></details><//>
    <${Section} title="Ключи"><${SecretsCard} /><//>
    <${Section} title="Расписания" count=${schedules.data?.schedules.length}><p class="muted small">Агент спит, пока его не разбудит событие. Расписание будит его по часам с твоим поручением. Время местное для машины, где работает сервис.</p>
      ${schedules.data ? html`<${Cards} items=${schedules.data.schedules} render=${(s) => html`<${ScheduleCard} s=${s} />`} />` : html`<${Loading} />`}
      <details onToggle=${(e) => s3(e.currentTarget.open)} data-form=${o3 ? 'open' : null}><summary>Добавить расписание</summary><${ScheduleForm} /></details><//>
    <${Section} title="Люди" count=${M.personas.length}>${M.personas.map((p) => html`<${Card} key=${p.id} k=${p.id} value=${p} render=${(x) => html`<${PersonaCard} p=${x} />`} />`)}
      <details onToggle=${(e) => s4(e.currentTarget.open)} data-form=${o4 ? 'open' : null}><summary>Добавить человека</summary><${PersonaForm} p=${null} /></details><//>`;
}

/** A text read only when its fold is opened: the memory of an agent or a role, the text of a role. */
function OnDemand({ summary, url, kinds, children }) {
  const [open, setOpen] = useState(false);
  return html`<details onToggle=${(e) => setOpen(e.currentTarget.open)} data-form=${open ? 'open' : null}><summary>${summary}</summary>${open ? html`<${Loaded} url=${url} kinds=${kinds}>${children}<//>` : null}</details>`;
}
function Loaded({ url, kinds, children }) {
  const q = useQuery(url, { kinds });
  return q.data ? children(q.data) : html`<${Loading} />`;
}
function SaveText({ initial, placeholder, method, path, field, ok, minHeight, extra, sizeKey }) {
  const d = useDraft(initial);
  return html`<${TextArea} draft=${d} placeholder=${placeholder} style=${minHeight ? `min-height:${minHeight}px` : null} sizeKey=${sizeKey} />
    <div class="row" style="margin-top:6px"><${Act} method=${method} path=${path} body=${() => (field === 'prompt' && !d.value.trim() ? false : { [field]: d.value })} ok=${ok} then=${() => d.reset(d.value)}>Сохранить<//>${extra}</div>`;
}

function AgentCard({ a, depth }) {
  const r = role(a.roleId); const note = useDraft('');
  return html`<div style=${`margin-left:${Math.min(depth, 4) * 20}px`}>
    <div class="row"><span class=${`dot ${a.running ? 'working' : a.status === 'paused' ? 'paused' : ''}`}></span><b>${a.alias}</b><${Chip}>${r?.title}<//><span class="muted small">${a.running ? 'работает' : a.status === 'paused' ? 'на паузе' : 'ждёт'}</span><span class="grow"></span>
      <span class="muted small">$${a.costUsd.toFixed(2)}</span>${a.running ? html`<${Act} path=${`/agents/${a.id}/interrupt`} body=${{}} ok="Ход прерван">Прервать ход<//>` : null}
      <${Act} method="PATCH" path=${`/agents/${a.id}`} body=${{ status: a.status === 'paused' ? 'idle' : 'paused' }}>${a.status === 'paused' ? 'Возобновить' : 'Пауза'}<//></div>
    <div class="small muted" style="margin-top:4px">${r?.responsibilities}</div>
    ${a.mcp?.length ? html`<div class="small" style="margin-top:4px">Лично подключено: ${a.mcp.map((m) => html`<${Chip} key=${m.name} title=${m.tools.join(', ')} style="margin-right:4px">${m.name}<//>`)}</div>` : null}
    ${a.queued.length ? html`<div class="small" style="margin-top:6px">В очереди: ${a.queued.map((w) => html`<${Chip} key=${w.id} style="margin-right:4px">${w.title}<//>`)}</div>` : null}
    ${a.lastRun?.summary ? html`<div class="quote small">${a.lastRun.summary}</div>` : null}${a.lastRun?.error ? html`<div class="chip bad">${a.lastRun.error.slice(0, 200)}</div>` : null}
    <div class="row" style="margin-top:8px"><div class="grow"><${TextInput} wide draft=${note} placeholder=${`Написать ${a.alias}: указание или вопрос`} /></div><${Act} path=${`/agents/${a.id}/note`} body=${() => (note.value.trim() ? { text: note.value } : false)} ok="Передано" then=${() => note.reset('')}>Отправить<//></div>
    <${MemoryFold} scope="agent" id=${a.id} summary="Память агента" placeholder="Память агента пуста" journalSave=${(v) => ['PATCH', `/agents/${a.id}/memory`, { memory: v }]} /></div>`;
}

function AgentForm() {
  const alias = useDraft(''); const [r, setR] = useState(M.roles[0]?.name ?? ''); const [boss, setBoss] = useState('');
  return html`<div class="card row"><${Field} label="Имя"><${TextInput} draft=${alias} placeholder="Имя" /><//>
    <${Field} label="Роль"><select value=${r} onChange=${(e) => setR(e.currentTarget.value)}>${M.roles.map((x) => html`<option key=${x.id} value=${x.name}>${x.title}</option>`)}</select><//>
    <${Field} label="Подчиняется"><select value=${boss} onChange=${(e) => setBoss(e.currentTarget.value)}><option value="">владельцу</option>${M.agents.map((a) => html`<option key=${a.id} value=${a.id}>${a.alias}</option>`)}</select><//>
    <${Act} cls="primary" path="/agents" body=${() => (alias.value.trim() ? { projectId: P, alias: alias.value.trim(), role: r, reportsTo: boss || null } : false)} ok="Агент добавлен" then=${() => alias.reset('')}>Добавить<//></div>`;
}

function RoleCard({ r }) {
  return html`<div class="row"><b>${r.title}</b>${r.customPrompt ? html`<${Chip} cls="warn">текст изменён тобой<//>` : null}</div>
    <div class="small muted" style="margin-top:4px">${r.responsibilities}</div>
    ${r.mcp && r.mcp.length ? html`<div class="small muted" style="margin-top:4px">Внешние инструменты: ${r.mcp.map((m) => `${m.name} (${m.tools.join(', ')})`).join('; ')}</div>` : null}
    <${OnDemand} summary="Память роли" url=${`/roles/${r.id}/text`} kinds=${['meta']}>${(d) => html`<p class="muted small">Что верно для этой роли в любом проекте: приёмы работы, твои правила для роли. Агенты дополняют её сами, ты можешь править.</p><${SaveText} initial=${d.memory} placeholder="Память роли пуста" method="PATCH" path=${`/roles/${r.id}`} field="memory" ok="Память сохранена" sizeKey=${`rmem:${r.id}`} />`}<//>
    <${OnDemand} summary="Текст роли" url=${`/roles/${r.id}/text`} kinds=${['meta']}>${(d) => html`<p class="muted small">${d.customPrompt ? 'Это твой текст. Встроенный текст роли обновляется вместе с aya, твой остаётся как есть.' : 'Это встроенный текст, он обновляется вместе с aya. Если сохранишь правку, роль останется на твоём тексте и обновления встроенного до неё не дойдут. Для отдельного правила удобнее память роли.'}</p>
      <${SaveText} initial=${d.promptText} method="PATCH" path=${`/roles/${r.id}`} field="prompt" ok="Текст роли сохранён" minHeight=${260} sizeKey=${`rtext:${r.id}`}
        extra=${d.customPrompt && d.builtin ? html`<${Act} method="PATCH" path=${`/roles/${r.id}`} body=${{ resetPrompt: true }} confirm=${`Вернуть роли «${r.title}» встроенный текст? Твой текст будет потерян.`} ok="Возвращён встроенный текст">Вернуть встроенный<//>` : null} />`}<//>`;
}

const MCP_EXAMPLE = '[{"name": "mail", "command": "…", "args": [], "env": {"TOKEN": "${MAIL_TOKEN}"}, "tools": ["search"]}] или удалённый: [{"name": "docs", "url": "https://…/mcp", "headers": {"Authorization": "Bearer ${DOCS_TOKEN}"}, "tools": ["search"]}]';
function RoleForm() {
  const f = { name: useDraft(''), title: useDraft(''), resp: useDraft(''), prompt: useDraft(''), tools: useDraft(''), mcp: useDraft('') };
  const body = () => {
    let mcp = [];
    try { mcp = f.mcp.value.trim() ? JSON.parse(f.mcp.value) : []; } catch { toast('Внешние инструменты: это не JSON'); return false; }
    return { name: f.name.value.trim(), title: f.title.value.trim(), responsibilities: f.resp.value, prompt: f.prompt.value, tools: f.tools.value.split(',').map((x) => x.trim()).filter(Boolean), mcp };
  };
  return html`<div class="card"><div class="row"><${Field} label="Имя (латиницей)"><${TextInput} draft=${f.name} placeholder="assistant" /><//><${Field} label="Название"><${TextInput} draft=${f.title} placeholder="Помощник" /><//></div>
    <${Field} label="Обязанности"><${TextArea} draft=${f.resp} placeholder="За что отвечает" /><//><${Field} label="Текст роли"><${TextArea} draft=${f.prompt} placeholder="Текст роли: кто она и как работает" style="min-height:160px" /><//>
    <${Field} label="Инструменты команды"><${TextInput} wide draft=${f.tools} placeholder="инструменты команды через запятую; пусто — общий набор" /><//>
    <${Field} label="Внешние инструменты (MCP)"><${TextArea} draft=${f.mcp} placeholder=${MCP_EXAMPLE} /><//>
    <p class="muted small">Сервер получает только PATH, HOME и свои переменные; $${'{'}ИМЯ} берётся из окружения сервиса. Роли доступны только перечисленные инструменты сервера.</p>
    <${Act} cls="primary" path="/roles" body=${body} ok="Роль добавлена" then=${() => Object.values(f).forEach((d) => d.reset(''))}>Добавить роль<//></div>`;
}

function SecretsCard() {
  const q = useQuery('/secrets', { kinds: [] });
  const name = useDraft(''); const value = useDraft('');
  return html`<div class="card"><p class="muted small">Токены ботов и секреты внешних инструментов. Значение после сохранения не показывается никому, агенты видят только имена. В проекте и роли ключ указывается по имени, в настройках сервера — как $${'{'}ИМЯ}.</p>
    ${!q.data ? (q.error ? html`<p class="muted small">${q.error.message}</p>` : html`<p class="muted small">Загружаю…</p>`) : q.data.names.length ? html`<div class="row">${q.data.names.map((n) => html`<${Chip} key=${n}>${n} <${Act} cls="link" method="DELETE" path=${`/secrets/${encodeURIComponent(n)}`} confirm=${`Удалить ключ ${n}?`} ok="Удалён" then=${q.reload}>×<//><//>`)}</div>` : html`<p class="muted small">Ключей пока нет.</p>`}
    <div class="row" style="margin-top:8px"><${TextInput} draft=${name} placeholder="ИМЯ_КЛЮЧА" /><div class="grow"><input type="password" class="wide" placeholder="значение" autocomplete="off" value=${value.value} onInput=${(e) => value.set(e.currentTarget.value)} data-dirty=${value.dirty ? '1' : null} /></div>
      <${Act} cls="primary" method="PUT" path=${`/secrets/${encodeURIComponent(name.value.trim())}`} body=${() => (name.value.trim() && value.value ? { value: value.value } : false)} ok="Ключ сохранён" then=${() => { value.reset(''); name.reset(''); q.reload(); }}>Сохранить<//></div></div>`;
}

/** How often or when a schedule runs, changed in place: minutes for an interval, the time of day for a daily one. */
function Timing({ s }) {
  const every = !!s.everyMinutes; const d = useDraft(String(every ? s.everyMinutes : s.at ?? ''));
  if (s.once) return null;
  const body = () => { const v = every ? Number(d.value) : d.value; if (!v || (every && v === s.everyMinutes) || (!every && v === s.at)) return false; return every ? { everyMinutes: v } : { at: v }; };
  return html`<label class="inline">${every ? 'каждые' : 'в'}<input type=${every ? 'number' : 'time'} min=${every ? (s.minMinutes ? 1 : 5) : null} step=${every ? 5 : null} style=${every ? 'width:5em' : null} value=${d.value} onInput=${(e) => d.set(e.currentTarget.value)} data-dirty=${d.dirty ? '1' : null} />${every ? 'мин' : null}
    <${Act} method="PATCH" path=${`/schedules/${s.id}`} body=${body} ok="Расписание изменено" then=${() => d.reset(d.value)}>Сохранить<//></label>`;
}
function ScheduleCard({ s }) {
  const a = agent(s.agentId);
  return html`<div class="row"><b>${s.title}</b><${Chip}>${a ? a.alias : s.agentId}<//><${Chip} cls="acc">${s.when}<//>${!s.enabled ? html`<${Chip} cls="warn">остановлено<//>` : null}<span class="grow"></span>
      <span class="muted small">${s.enabled ? `следующий запуск: ${time(s.nextRunAt)}` : ''}</span><${Timing} s=${s} />
      <${Act} method="PATCH" path=${`/schedules/${s.id}`} body=${{ enabled: !s.enabled }}>${s.enabled ? 'Остановить' : 'Включить'}<//>
      <${Act} method="DELETE" path=${`/schedules/${s.id}`} confirm=${`Удалить расписание «${s.title}»?`} ok="Удалено">Удалить<//></div>
    <div class="pre small" style="margin-top:6px">${s.text}</div>`;
}
function ScheduleForm() {
  const [who, setWho] = useState(M.agents[0]?.id ?? '');
  const f = { title: useDraft(''), text: useDraft(''), every: useDraft(''), fast: useDraft(''), at: useDraft(''), days: useDraft(''), hours: useDraft('') };
  return html`<div class="card"><div class="row"><${Field} label="Кому"><select value=${who} onChange=${(e) => setWho(e.currentTarget.value)}>${M.agents.map((a) => html`<option key=${a.id} value=${a.id}>${a.alias} · ${role(a.roleId)?.title}</option>`)}</select><//><div class="grow"><${Field} label="Название"><${TextInput} wide draft=${f.title} placeholder="Название" /><//></div></div>
    <${Field} label="Поручение"><${TextArea} draft=${f.text} placeholder="Поручение агенту: что проверить и что делать с найденным" /><//>
    <div class="row"><${Field} label="Каждые N минут"><${TextInput} draft=${f.every} placeholder="например, 30" inputmode="numeric" /><//><${Field} label="при движении от N минут"><${TextInput} draft=${f.fast} placeholder="например, 1" inputmode="numeric" /><//><${Field} label="или в это время"><${TextInput} draft=${f.at} placeholder="ЧЧ:ММ" /><//><${Field} label="по дням недели (1 — понедельник)"><${TextInput} draft=${f.days} placeholder="1,2,3,4,5 (пусто: каждый день)" /><//><${Field} label="интервал — только в часы"><${TextInput} draft=${f.hours} placeholder="09:00-21:00 (пусто: круглые сутки)" /><//></div>
    <div class="row" style="margin-top:8px"><${Act} cls="primary" path="/schedules" body=${() => ({ agentId: who, title: f.title.value, text: f.text.value, everyMinutes: f.every.value ? Number(f.every.value) : null, minMinutes: f.fast.value ? Number(f.fast.value) : null, at: f.at.value.trim() || null, hours: f.hours.value.trim() || null, days: f.days.value.trim() ? f.days.value.split(',').map((x) => Number(x.trim())) : null })} ok="Расписание создано" then=${() => Object.values(f).forEach((d) => d.reset(''))}>Создать<//></div></div>`;
}

function ClassPicker({ value, onChange }) {
  return html`<div class="row">${Object.entries(M.classes).map(([k, v]) => html`<label class="inline" key=${k} style="margin-right:10px"><input type="checkbox" checked=${value.includes(k)} onChange=${(e) => onChange(e.currentTarget.checked ? [...value, k] : value.filter((x) => x !== k))} />${v}</label>`)}</div>`;
}
function PersonaForm({ p }) {
  const f = { name: useDraft(p?.name ?? ''), title: useDraft(p?.title ?? ''), expertise: useDraft(p?.expertise ?? ''), address: useDraft(p?.address ?? ''), hours: useDraft(String(p?.responseHours ?? 24)), limit: useDraft(p?.contactLimitPerWeek != null ? String(p.contactLimitPerWeek) : ''), notes: useDraft(p?.notes ?? '') };
  const [req, setReq] = useState(p?.classesRequired ?? []); const [adv, setAdv] = useState(p?.classesAdvisory ?? []); const [subOn, setSubOn] = useState(!!p?.substituteOn); const [sub, setSub] = useState(p?.substituteClasses ?? []); const [handoff, setHandoff] = useState(!!p?.handoff);
  const body = () => ({ name: f.name.value, title: f.title.value, expertise: f.expertise.value, address: f.address.value, responseHours: Number(f.hours.value) || 24, contactLimitPerWeek: f.limit.value ? Number(f.limit.value) : null, notes: f.notes.value, classesRequired: req, classesAdvisory: adv, substituteOn: subOn, substituteClasses: sub, handoff });
  return html`<div class="card"><div class="row"><div class="grow"><${Field} label="Имя"><${TextInput} wide draft=${f.name} /><//></div><div class="grow"><${Field} label="Должность"><${TextInput} wide draft=${f.title} /><//></div></div>
    <${Field} label="Экспертиза"><${TextArea} draft=${f.expertise} /><//>
    <div class="row"><${Field} label="Адрес в канале"><${TextInput} draft=${f.address} placeholder="@имя или #канал" /><//><${Field} label="Ждём ответа, часов"><${TextInput} draft=${f.hours} inputmode="numeric" /><//><${Field} label="Обращений в неделю"><${TextInput} draft=${f.limit} placeholder="без лимита" inputmode="numeric" /><//></div>
    <${Field} label="Ответ обязателен для классов"><${ClassPicker} value=${req} onChange=${setReq} /><//><${Field} label="Только совет для классов"><${ClassPicker} value=${adv} onChange=${setAdv} /><//>
    <${Field} label="Заметки"><${TextArea} draft=${f.notes} placeholder="Как человек предпочитает общаться, что ему важно" /><//>
    <div style="margin-top:10px"><label class="inline"><input type="checkbox" checked=${subOn} onChange=${(e) => setSubOn(e.currentTarget.checked)} />ИИ-подмена включена (отвечает вместо человека, решения помечаются на пересмотр)</label></div>
    <${Field} label="Подмена вправе решать классы (только обратимые решения)"><${ClassPicker} value=${sub} onChange=${setSub} /><//>
    <div style="margin-top:10px"><label class="inline"><input type="checkbox" checked=${handoff} onChange=${(e) => setHandoff(e.currentTarget.checked)} />Внешний исполнитель (бот): работу делает сам, его сообщения агент получает пачкой, когда он затих</label></div>
    <div class="row" style="margin-top:10px"><${Act} cls="primary" method=${p ? 'PATCH' : 'POST'} path=${p ? `/personas/${p.id}` : '/personas'} body=${body} ok=${p ? 'Сохранено' : 'Добавлено'}>${p ? 'Сохранить' : 'Добавить'}<//></div></div>`;
}
function PersonaCard({ p }) {
  const [open, setOpen] = useState(false);
  if (p.isOwner) return html`<b>${p.name}</b> <${Chip} cls="acc">владелец<//><div class="small muted">Вершина иерархии: классифицирует решения, утверждает контакты и сообщения, может вмешаться на любом шаге.</div>`;
  return html`<details onToggle=${(e) => setOpen(e.currentTarget.open)} data-form=${open ? 'open' : null}><summary><b>${p.name}</b>${p.title ? ` · ${p.title}` : ''}${p.substituteOn ? html`<${Chip} cls="warn" style="margin-left:8px">ИИ-подмена<//>` : null}${p.handoff ? html`<${Chip} style="margin-left:8px">исполнитель<//>` : null}<span class="muted small">${p.expertise ? ` — ${p.expertise.slice(0, 90)}` : ''}</span></summary>${open ? html`<${PersonaForm} p=${p} />` : null}</details>`;
}

// ------------------------------------------------------------------ style
function Style() {
  const q = useQuery('/lessons', { kinds: ['meta'] });
  const text = useDraft(''); const [scope, setScope] = useState('all'); const [who, setWho] = useState('');
  const options = scope === 'role' ? M.roles.map((r) => [r.id, r.title]) : scope === 'persona' ? M.personas.filter((p) => !p.isOwner).map((p) => [p.id, p.name]) : [];
  useEffect(() => { setWho(options[0]?.[0] ?? ''); }, [scope]);
  const groups = { all: [], role: [], persona: [] }; for (const l of q.data?.lessons ?? []) groups[l.scope].push(l);
  const whoOf = (l) => (l.scope === 'role' ? role(l.scopeId)?.title : l.scope === 'persona' ? persona(l.scopeId)?.name : '');
  return html`<h1>Стиль общения</h1><p class="muted">Правила, по которым агенты пишут людям. Они подставляются при составлении каждого сообщения, поэтому действуют сразу. Уроки появляются и из твоих правок при одобрении.</p>
    <div class="card"><${Field} label="Новое правило"><${TextArea} draft=${text} placeholder="Например: без вступлений и благодарностей, сразу вопрос" /><//>
      <div class="row" style="margin-top:8px">Действует на:<select value=${scope} onChange=${(e) => setScope(e.currentTarget.value)}>${Object.entries(SCOPE_RU).map(([k, v]) => html`<option key=${k} value=${k}>${v}</option>`)}</select>
        ${scope !== 'all' ? html`<select value=${who} onChange=${(e) => setWho(e.currentTarget.value)}>${options.map(([v, t]) => html`<option key=${v} value=${v}>${t}</option>`)}</select>` : null}
        <${Act} cls="primary" path="/lessons" body=${() => ({ scope, scopeId: scope === 'all' ? null : who, text: text.value })} ok="Правило добавлено" then=${() => text.reset('')}>Добавить<//></div></div>
    ${!q.data ? html`<${Loading} />` : Object.entries(groups).map(([sc, list]) => html`<${Section} key=${sc} title=${`Охват: ${SCOPE_RU[sc]}`} count=${list.length}>
      <${Cards} items=${list} empty="Нет." cls=${(l) => `card${l.active ? '' : ' off'}`} render=${(l) => html`<${LessonCard} l=${l} who=${whoOf(l)} />`} /><//>`)}`;
}
function LessonCard({ l, who }) {
  const t = useDraft(l.text);
  return html`<div class="row">${who ? html`<${Chip} cls="acc">${who}<//>` : null}<${Chip}>${{ edit: 'из твоей правки', rule: 'правило', reject: 'из отклонения' }[l.source]}<//><span class="muted small">${date(l.createdAt)}</span></div>
    <${TextArea} draft=${t} sizeKey=${`lesson:${l.id}`} />
    ${l.before ? html`<details><summary>Пример: было и стало</summary><div class="quote before">${l.before}</div>${l.after ? html`<div class="quote after">${l.after}</div>` : null}</details>` : null}
    <div class="row" style="margin-top:8px"><${Act} method="PATCH" path=${`/lessons/${l.id}`} body=${() => ({ text: t.value })} ok="Сохранено" then=${() => t.reset(t.value)}>Сохранить текст<//><${Act} method="PATCH" path=${`/lessons/${l.id}`} body=${{ active: !l.active }}>${l.active ? 'Выключить' : 'Включить'}<//></div>`;
}

// ------------------------------------------------------------------ autonomy
function Autonomy() {
  const q = useQuery(pq('/autonomy'), { kinds: ['decision', 'meta'], match: inProject(P), throttle: 1000 });
  if (!q.data) return html`<h1>Автономия</h1><${Loading} />`;
  const S = q.data; const classes = Object.keys(M.classes);
  const lvl = (roleId, k) => S.levels.find((x) => x.roleId === roleId && x.klass === k)?.level ?? 1;
  const st = (roleId, k) => S.stats.find((x) => x.roleId === roleId && x.klass === k);
  const own = (roleId, k) => S.projectLevels.find((x) => x.roleId === roleId && x.klass === k)?.level ?? null;
  const here = project()?.name ?? 'этом проекте';
  const setLevel = (body, ok) => act('POST', '/autonomy', body).then(() => toast(ok), () => {});
  return html`<h1>Автономия</h1>
    <p class="muted">Ступень 1: всё классифицируешь ты. Ступень 2: агент решает сам, ты видишь решение и можешь отменить. Ступень 3: полная автономия с выборочной проверкой. Необратимые решения всегда идут к тебе, на любой ступени.</p>
    <p class="muted">Общая ступень действует во всех проектах. Для проекта «${here}» можно задать свою: она важнее общей.</p>
    ${M.roles.map((r) => html`<div class="card scroll" key=${r.id}><h3>${r.title}</h3><table><tbody><tr><th>Класс решений</th><th>Ты классифицировал</th><th>Самооценка совпала</th><th>Рекомендация принята</th><th>Отменено тобой</th><th>Общая ступень</th><th>В проекте «${here}»</th></tr>
      ${classes.map((k) => { const s = st(r.id, k); return html`<tr key=${k}><td>${M.classes[k]}</td><td>${s?.classified ?? 0}</td><td>${s?.classified ? `${s.matched} из ${s.classified}` : '—'}</td><td>${s?.resolved ? `${s.recommended} из ${s.resolved}` : '—'}</td><td>${s?.overridden ?? 0}</td>
        <td><select value=${String(lvl(r.id, k))} onChange=${(e) => setLevel({ roleId: r.id, klass: k, level: Number(e.currentTarget.value) }, 'Ступень изменена')}>${[1, 2, 3].map((n) => html`<option key=${n} value=${String(n)}>${n}</option>`)}</select></td>
        <td><select value=${String(own(r.id, k) ?? '')} onChange=${(e) => setLevel({ roleId: r.id, klass: k, level: e.currentTarget.value ? Number(e.currentTarget.value) : null, projectId: P }, 'Ступень проекта изменена')}>${[['', 'как общая'], ['1', '1'], ['2', '2'], ['3', '3']].map(([v, t]) => html`<option key=${v} value=${v}>${t}</option>`)}</select></td></tr>`; })}</tbody></table></div>`)}`;
}

// ------------------------------------------------------------------ the dashboard of assignments
const reqOpen = new Set();
function Inbox() {
  const [filter, setFilter] = useState('');
  const inbox = useQuery('/inbox', { kinds: ['decision', 'message', 'task', 'meta', 'project', 'assignment'], throttle: 1000 });
  const list = useQuery(`/assignments/list${filter ? `?project=${encodeURIComponent(filter)}` : ''}`, { kinds: ['assignment'], match: (it, d) => !it.id || ![...(d?.items ?? []), ...(d?.pinned ?? [])].some((x) => x.id === it.id) });
  const [older, setOlder] = useState({ items: [], next: undefined });
  useEffect(() => setOlder({ items: [], next: undefined }), [filter]);
  const I = inbox.data; const L = list.data;
  if (!I) return html`<h1>Поручения</h1><${Loading} />`;
  const KIND = { decision: 'решение', message: 'сообщение на одобрение', contact: 'контакт на утверждение', merge: 'слияние', person: 'карточка человека' };
  const go = (w) => { chooseProject(w.projectId); location.hash = `#${w.page}`; };
  const total = Object.values(L?.counts ?? {}).reduce((a, b) => a + b, 0);
  const seen = new Set((L?.items ?? []).map((x) => x.id));
  const rows = [...(L?.items ?? []), ...older.items.filter((x) => !seen.has(x.id))];
  const next = older.next === undefined ? L?.next : older.next;
  return html`<h1>Поручения</h1>
    <p class="muted">Всё, что ты поручил агентам во всех проектах, и что они ответили. Строка раскрывается в полный ответ. Сверху то, что стоит, пока ты не решишь.</p>
    <div class="grid"><${Stat} n=${I.assignments.total} l="поручений всего" /><${Stat} n=${I.assignments.done} l="с ответом" /><${Stat} n=${I.assignments.active} l="в работе" />
      <${Stat} n=${I.waiting.length} l="ждёт тебя" attn=${I.waiting.length > 0} /><${Stat} n=${I.gaps.length} l="нечем сделать" attn=${I.gaps.length > 0} /><${Stat} n=${`$${I.assignments.costUsd.toFixed(2)}`} l="стоили ответы" /></div>
    ${I.waiting.length ? html`<${Section} title="Ждёт тебя" count=${I.waiting.length}><${Cards} items=${I.waiting} keyOf=${(w) => `${w.kind}:${w.id ?? `${w.agentId}:${w.personaId}`}`} cls="card attn" render=${(w) => html`<${WaitingCard} w=${w} KIND=${KIND} go=${go} />`} /><//>` : null}
    ${I.reports.length ? html`<${Section} title="Команда сообщает" count=${I.reports.length}><details open><summary>Последнее: ${new Date(I.reports[0].at).toLocaleString('ru')}</summary>
      <${Cards} items=${I.reports} render=${(r) => html`<div class="row"><${Chip} cls="acc">${r.project}<//><b>${r.agent}</b><span class="muted small">${new Date(r.at).toLocaleString('ru')}</span><span class="grow"></span><${Act} title="Убрать из списка: разобрано или больше не нужно" path=${`/reports/${r.id}/settle`} body=${{}} ok="Снято">Разобрано<//></div><div class="pre" style="margin-top:6px">${r.text}</div>`} /></details><//>` : null}
    ${I.gaps.length ? html`<${Section} title="Команде нечем это сделать" count=${I.gaps.length}><p class="muted small">Здесь не вопросы к тебе, а то, чего не хватает самой aya: инструмента, параметра или доступа. Когда это добавлено, закрой запись: агентов разбудят, и работа продолжится.</p>
      <${Cards} items=${I.gaps} cls="card attn" render=${(g) => html`<${GapCard} g=${g} />`} /><//>` : null}
    ${I.atExecutor.length ? html`<${Section} title="Сейчас у исполнителя" count=${I.atExecutor.length}>${I.atExecutor.map((t) => html`<div class="card row" key=${t.taskId}><${Chip} cls="acc">${t.project}<//><${Chip}>${t.executorStatus || ''}<//><span class="grow">${t.title}</span>${t.executorUrl ? html`<a href=${t.executorUrl} target="_blank" rel="noopener">Открыть в sdlc</a>` : null}</div>`)}<//>` : null}
    ${L?.pinned.length ? html`<${Section} title="Закреплённые" count=${L.pinned.length}><${Cards} items=${L.pinned} cls="card-wrap" render=${(x) => html`<${AssignmentRow} x=${x} />`} /><//>` : null}
    <${Section} title="Поручения и ответы">
      <div class="row">${[['', `Все (${total})`], ...(L?.projects ?? []).filter((p) => L.counts[p.id]).map((p) => [p.id, `${p.name} (${L.counts[p.id]})`])].map(([id, label]) => html`<button key=${id} class=${id === filter ? 'primary' : ''} onClick=${() => setFilter(id)}>${label}</button>`)}</div>
      ${!L ? html`<${Loading} />` : html`<${Cards} items=${rows} cls="card-wrap" empty=${L.pinned.length ? 'Остальных нет: всё закреплено.' : 'Поручений пока не было. Написать агенту можно на странице «Команда».'} render=${(x) => html`<${AssignmentRow} x=${x} />`} />`}
      ${next ? html`<button class="more" onClick=${async () => { const r = await get(`/assignments/list?${filter ? `project=${encodeURIComponent(filter)}&` : ''}cursor=${encodeURIComponent(next)}`); setOlder((o) => ({ items: [...o.items, ...r.items], next: r.next })); }}>Показать ещё</button>` : null}<//>`;
}
function GapCard({ g }) {
  const note = useDraft('');
  return html`<div class="row"><${Chip} cls="acc">${g.project}<//><span class="muted small">${g.agent} · ${new Date(g.createdAt).toLocaleString('ru')}</span></div>
    <div style="margin-top:6px"><b>${g.what}</b></div><div class="small">Не хватает: ${g.needed}</div>${g.task ? html`<div class="small muted">Задача: ${g.task}</div>` : null}
    <div class="row" style="margin-top:8px"><div class="grow"><${TextInput} wide draft=${note} placeholder="Что изменилось (агенты это прочитают)" /></div><${Act} path=${`/gaps/${g.id}/close`} body=${() => ({ note: note.value || undefined })} ok="Закрыто, агенты разбужены">Закрыть<//></div>`;
}
/** An assignment of the owner: one line with the gist of the answer; unfolded, the whole answer, read then. */
function AssignmentRow({ x: initial }) {
  const x = useEntity('assignment', initial.id, initial, `/assignments/${initial.id}`) ?? initial;
  const [open, setOpen] = useState(reqOpen.has(initial.id));
  const L = { queued: ['в очереди', ''], running: ['в работе', 'acc'], done: ['есть ответ', 'ok'], failed: ['сбой', 'bad'], aborted: ['прервано', 'warn'] };
  const [label, chip] = L[x.status] || [x.status, ''];
  const ask = x.text.replace(/^\s*(Задача от владельца|Ответ владельца|Решение владельца)[^.:]*[.:]\s*/, '');
  const gist = x.gist ?? (x.answer.split('\n').map((l) => l.replace(/^[#>*\-\s]+/, '').replace(/[*`]/g, '').trim()).find((l) => l.length > 20) || '').slice(0, 220);
  return html`<details class="card" open=${open} onToggle=${(e) => { const o = e.currentTarget.open; if (o) reqOpen.add(x.id); else reqOpen.delete(x.id); setOpen(o); }}>
    <summary><span class="row"><${Chip} cls=${chip}>${label}<//><${Chip} cls="acc">${x.project}<//><b>${x.agent}</b><span class="muted small">${x.role} · ${new Date(x.createdAt).toLocaleString('ru')}${x.answeredAt ? ` → ${time(x.answeredAt)}` : ''}${x.costUsd ? ` · $${x.costUsd.toFixed(2)}` : ''}</span><span class="grow"></span>
      <${Act} title=${x.pinned ? 'Убрать из закреплённых' : 'Держать наверху, чтобы не уходило в историю'} path=${`/assignments/${x.id}/pin`} body=${{ pinned: !x.pinned }} ok=${x.pinned ? 'Откреплено' : 'Закреплено'}>${x.pinned ? 'Открепить' : 'Закрепить'}<//></span>
      <div style="margin-top:6px">${ask.length > 200 ? `${ask.slice(0, 200)}…` : ask}</div>${gist ? html`<div class="muted small" style="margin-top:4px">→ ${gist}</div>` : null}</summary>
    ${open ? html`<${Loaded} url=${`/assignments/${x.id}`} kinds=${['assignment']}>${(full) => html`<div class="quote small pre">${full.text}</div>${full.error ? html`<div class="chip bad">${full.error.slice(0, 300)}</div>` : null}${full.answer ? md(full.answer) : html`<${Empty}>Ответа ещё нет.<//>`}`}<//>` : null}</details>`;
}

/** One thing that waits for the owner, with what can be done about it right here. */
function WaitingCard({ w, KIND, go }) {
  const comment = useDraft(''); const reason = useDraft('');
  const head = html`<div class="row"><${Chip} cls="acc">${w.project}<//><${Chip} cls="warn">${KIND[w.kind]}<//>${w.by ? html`<span class="muted small">${w.kind === 'message' ? `${w.by} → ${w.to}` : w.kind === 'merge' ? `делал(а) ${w.by}` : `предлагает ${w.by}`}</span>` : null}<span class="grow"></span>
    ${w.executorUrl ? html`<a href=${w.executorUrl} target="_blank" rel="noopener" class="small">Открыть в sdlc</a>` : null}${w.prUrl ? html`<a href=${w.prUrl} target="_blank" rel="noopener" class="small">PR</a>` : null}<button onClick=${() => go(w)}>Подробно</button></div>`;
  if (w.kind === 'decision') {
    const choose = (key) => ({ path: `/decisions/${w.id}/${w.status === 'candidate' ? 'classify' : 'override'}`, body: () => (w.status === 'candidate' ? { pivotal: w.proposedPivotal, decider: { kind: 'owner' }, chosen: key, comment: comment.value || undefined } : { chosen: key, comment: comment.value || undefined }) });
    return html`${head}<div style="margin-top:6px"><b>${w.title}</b></div>
      ${w.context ? html`<details><summary>Суть вопроса</summary>${md(w.context)}${w.rationale ? html`<p class="small muted">Обоснование рекомендации: ${w.rationale}</p>` : null}</details>` : null}
      <div style="margin-top:8px;display:flex;flex-direction:column;gap:6px">${w.options.map((o) => { const c = choose(o.key); return html`<div class="row" key=${o.key}><${Act} cls=${o.key === w.recommendation ? 'primary' : ''} path=${c.path} body=${c.body} ok=${`Решено: ${o.key}`}>Выбрать ${o.key}<//><div class="grow">${o.label}${o.key === w.recommendation ? html`<${Chip} cls="ok" style="margin-left:6px">рекомендация<//>` : null}${o.consequences ? html`<div class="small muted">${o.consequences}</div>` : null}</div></div>`; })}</div>
      <div class="row" style="margin-top:8px"><div class="grow"><${TextInput} wide draft=${comment} placeholder="Комментарий к решению (необязательно)" /></div>
        ${w.status === 'candidate' && w.proposedDecider.kind !== 'owner' ? html`<${Act} title="Принять оценку агента: решение примет тот, кого он назвал" path=${`/decisions/${w.id}/classify`} body=${{ pivotal: w.proposedPivotal, decider: w.proposedDecider }} ok="Передано">Пусть решает ${w.proposedDeciderName} (выберет ${w.recommendation})<//>` : null}</div>`;
  }
  if (w.kind === 'merge') {
    return html`${head}<div style="margin-top:6px"><b>${w.title}</b></div><div class="small muted">Работа готова и ждёт слияния в ${w.into}. ${w.accepted ? 'Приёмка пройдена.' : 'Приёмка ещё не пройдена: задача на проверке.'}</div>
      <div class="row" style="margin-top:8px"><${Act} cls="primary" path=${`/tasks/${w.id}/land`} body=${{}} confirm=${`Слить «${w.title}» в ${w.into}? Отменить слияние из aya нельзя.`} ok="Слито">Слить<//>${w.prUrl ? html`<a href=${w.prUrl} target="_blank" rel="noopener">Посмотреть PR</a>` : null}</div>`;
  }
  if (w.kind === 'message') {
    return html`${head}<div class="quote pre">${w.draft}</div>
      <div class="row" style="margin-top:8px"><${Act} cls="primary" path=${`/messages/${w.id}/approve`} body=${{}} ok="Отправлено">Одобрить как есть<//><div class="grow"><${TextInput} wide draft=${reason} placeholder="Причина, если отклоняешь" /></div>
        <${Act} path=${`/messages/${w.id}/reject`} body=${() => (reason.value.trim() ? { reason: reason.value.trim() } : (toast('Напиши причину'), false))} ok="Отклонено">Отклонить<//></div>
      <p class="small muted">Поправить текст перед отправкой и сохранить урок стиля можно в «Подробно».</p>`;
  }
  if (w.kind === 'person') {
    return html`${head}<div style="margin-top:6px"><b>${w.title}</b></div>${w.expertise ? html`<div class="small" style="margin-top:4px">${w.expertise}</div>` : null}
      <div class="small" style="margin-top:4px">Зачем: ${w.why}</div><div class="small muted" style="margin-top:4px">Откуда: ${w.source}${w.address ? ` · ${w.channel === 'telegram' ? 'Telegram' : 'Slack'} ${w.address}` : ''}</div>
      ${w.similarTo ? html`<div class="small" style="margin-top:4px"><b>Похож на уже известных: </b>${w.similarTo}. Проверь, не тот ли это человек.</div>` : null}
      <div class="row" style="margin-top:8px"><${Act} cls="primary" path=${`/people/${w.id}/decide`} body=${{ approve: true }} ok="Карточка заведена">Завести карточку<//><${Act} path=${`/people/${w.id}/decide`} body=${{ approve: false }} ok="Не заводим">Не заводить<//></div>
      <p class="small muted">Карточка — это знание о человеке. Писать ему агент сможет только после отдельного одобрения контакта.</p>`;
  }
  return html`${head}<div style="margin-top:6px">Контакт: ${w.title}</div>
    <div class="row" style="margin-top:8px"><${Act} cls="primary" path="/contacts" body=${{ agentId: w.agentId, personaId: w.personaId, status: 'approved' }} ok="Контакт утверждён">Утвердить<//><${Act} path="/contacts" body=${{ agentId: w.agentId, personaId: w.personaId, status: 'denied' }} ok="Контакт отклонён">Отклонить<//></div>`;
}

// ------------------------------------------------------------------ knowledge
function Knowledge() {
  const q = useQuery('/knowledge', { kinds: ['meta'] });
  const [file, setFile] = useState(null);
  if (!q.data) return html`<h1>Знания</h1><${Loading} />`;
  const L = q.data.learning; const active = q.data.knowledge.filter((k) => k.status === 'active'); const reverted = q.data.knowledge.filter((k) => k.status === 'reverted');
  const exportSetup = async () => { const data = await get('/setup/export'); const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })); a.download = `aya-setup-${new Date().toISOString().slice(0, 10)}.json`; document.body.append(a); a.click(); a.remove(); };
  const importBody = async () => { if (!file) { toast('Выбери файл настроек'); return false; } try { return JSON.parse(await file.text()); } catch { toast('Это не JSON'); return false; } };
  return html`<h1>Знания</h1>
    <p class="muted">Раз в час aya читает твою новую обратную связь во всех проектах: отклонённые и поправленные сообщения, заметки агентам, изменённые решения. То, что не зависит от проекта, она записывает сюда сама: для всех агентов или для одной роли. Одобрять не нужно. Если выучено не то, отмени и назови причину: причина учитывается при следующем разборе.</p>
    <div class="card row"><span class="grow small muted">${L.lastRunAt ? `Последний разбор: ${new Date(L.lastRunAt).toLocaleString('ru')} — ${L.lastResult || ''}` : 'Разбора ещё не было.'}</span>
      <${Act} disabled=${!L.canLearn} path="/knowledge/learn" body=${{}} then=${(r) => toast(`Прочитано замечаний: ${r.read}, записано правил: ${r.added}`)}>Разобрать сейчас<//></div>
    <${Section} title="Выучено" count=${active.length}><${Cards} items=${active} empty="Пока ничего не выучено." render=${(k) => html`<${KnowledgeCard} k=${k} reasons=${q.data.revertReasons} />`} /><//>
    <${Section} title="Отменено тобой" count=${reverted.length}><${Cards} items=${reverted} empty="Нет." render=${(k) => html`<${KnowledgeCard} k=${k} reasons=${q.data.revertReasons} />`} /><//>
    <${Section} title="Сжатие памяти"><${MemoryCompression} /><//>
    <${Section} title="Перенос на другую машину"><div class="card"><p class="muted small">В файл попадает то, чему ты научил команду и что не привязано к проекту: общая память, память и тексты ролей, выученные правила, уроки стиля, ступени автономии. Урок стиля для отдельного человека переносится с его именем и на другой машине привяжется к человеку с тем же именем; если такого там нет, урок пропускается. Проекты, агенты, карточки людей, задачи и токены в файл не попадают, как и то, на чём основано каждое правило: там цитаты из переписки проекта. При загрузке добавляется то, чего здесь ещё нет; твои тексты ролей и ступени автономии берутся из файла.</p>
      <div class="row"><button onClick=${() => exportSetup().catch((e) => errorBar.push({ key: 'export', text: e.message, what: 'GET /setup/export' }))}>Скачать настройки</button><span class="grow"></span><input type="file" accept="application/json,.json" onChange=${(e) => setFile(e.currentTarget.files[0] ?? null)} />
        <${ImportButton} body=${importBody} /></div></div><//>`;
}
function ImportButton({ body }) {
  const [busy, setBusy] = useState(false);
  const run = async () => { setBusy(true); try { const b = await body(); if (b === false) return; const n = await act('POST', '/setup/import', b); toast(`Перенесено: ${Object.entries(n).filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join(', ') || 'нового не было'}`); } catch { /* on the error bar */ } finally { setBusy(false); release(); } };
  return html`<button disabled=${busy} data-busy=${busy ? '1' : null} onClick=${run}>Загрузить настройки</button>`;
}
function KnowledgeCard({ k, reasons }) {
  const r = k.roleId ? role(k.roleId) : null; const p = k.projectId ? M.projects.find((x) => x.id === k.projectId) : null;
  const [reason, setReason] = useState(''); const [editing, setEditing] = useState(false); const [draft, setDraft] = useState(k.text);
  if (editing) return html`<textarea rows="3" value=${draft} onInput=${(e) => setDraft(e.currentTarget.value)} data-dirty=${draft !== k.text ? '1' : null}></textarea>
    <div class="row" style="margin-top:8px"><${Act} method="PATCH" path=${`/knowledge/${k.id}`} body=${() => ({ text: draft })} ok="Правило изменено" then=${() => setEditing(false)}>Сохранить<//><button onClick=${() => { setDraft(k.text); setEditing(false); }}>Отмена</button></div>`;
  return html`<div class="row top"><div class="grow">${k.text}</div><${Chip} cls=${k.scope === 'all' ? 'acc' : ''}>${k.scope === 'all' ? 'для всех' : k.scope === 'project' ? `только проект «${p ? p.name : '—'}»` : `роль: ${r ? r.title : '—'}`}<//></div>
    <div class="small muted" style="margin-top:4px">${new Date(k.createdAt).toLocaleString('ru')}${p ? ` · из проекта «${p.name}»` : ''}${k.source === 'import' ? ' · перенесено из файла' : ''}${k.status === 'reverted' ? ` · отменено: ${reasons[k.revertReason] || k.revertReason || ''}` : ''}</div>
    ${k.basis ? html`<details><summary>На чём основано</summary><div class="pre small">${k.basis}</div></details>` : null}
    <div class="row" style="margin-top:8px">${k.status === 'active' ? html`<select value=${reason} onChange=${(e) => setReason(e.currentTarget.value)} data-dirty=${reason ? '1' : null}><option value="">Причина отмены…</option>${Object.entries(reasons).map(([v, t]) => html`<option key=${v} value=${v}>${t}</option>`)}</select>
      <${Act} path=${`/knowledge/${k.id}/revert`} body=${() => (reason ? { reason } : (toast('Выбери причину'), false))} ok="Отменено">Отменить<//><span class="grow"></span><button onClick=${() => { setDraft(k.text); setEditing(true); }}>Изменить текст</button>` : html`<${Act} path=${`/knowledge/${k.id}/restore`} body=${{}} ok="Возвращено">Вернуть<//>`}</div>`;
}

// ------------------------------------------------------------------ the log
function Feed() {
  const [events, setEvents] = useState(null); const [older, setOlder] = useState({ busy: false, done: false });
  useEffect(() => {
    let alive = true; const pid = P;
    get(pq('/events/history', 'limit=400')).then((r) => { if (alive) setEvents(r.events); }).catch(() => { if (alive) setEvents([]); });
    const off = onEvent((e) => { if (!e.projectId || e.projectId === pid) setEvents((xs) => (xs ? [...xs.filter((x) => x.id !== e.id), e].slice(-1000) : xs)); });
    return () => { alive = false; off(); };
  }, []);
  // what is older than the working log is read from the archive, a page at a time
  const more = async () => {
    setOlder({ busy: true, done: false });
    try { const before = events?.[0]?.id; const r = await get(pq('/events/history', `archive=1&limit=200${before ? `&before=${before}` : ''}`)); setEvents((xs) => [...r.events.filter((e) => !xs.some((x) => x.id === e.id)), ...xs]); setOlder({ busy: false, done: r.events.length < 200 }); }
    catch { setOlder({ busy: false, done: false }); }
  };
  return html`<h1>Лента</h1><p class="muted">Всё, что происходит в проекте: кто, что и на каком основании сделал. Твои действия выделены.</p>
    <div class="card feed">${!events ? html`<${Loading} />` : events.length ? events.slice().reverse().map((e) => html`<div key=${e.id} class=${`ev ${e.actorKind}`}><span class="t">${time(e.ts)}</span><span class="ty" title=${e.type}>${e.type}</span><span class="tx">${e.summary}</span></div>`) : html`<${Empty}>Событий пока нет.<//>`}</div>
    ${older.done ? html`<p class="muted small">Раньше событий нет.</p>` : html`<button class="more" disabled=${older.busy} onClick=${more}>${older.busy ? 'Загружаю…' : 'Показать раньше (из архива тоже)'}</button>`}`;
}

// ------------------------------------------------------------------ the outside world
function World() {
  const q = useQuery(pq('/world'), { kinds: ['message', 'decision', 'meta'], match: inProject(P), throttle: 1000 });
  const f = { key: useDraft(''), title: useDraft(''), desc: useDraft('') };
  if (!q.data) return html`<h1>Внешний мир</h1><${Loading} />`;
  return html`<h1>Внешний мир</h1><p class="muted">Настоящие каналы пока не подключены. Здесь ты играешь за людей снаружи: отвечаешь на сообщения агентов и заводишь задачи в трекере компании.</p>
    <${Section} title="Сообщения, на которые ещё нет ответа" count=${q.data.waiting.length}><${Cards} items=${q.data.waiting} empty="Нет." render=${(m) => html`<${SimReply} m=${m} />`} /><//>
    <${Section} title="Трекер компании" count=${q.data.tracker.length}>${q.data.tracker.length ? html`<div class="card scroll"><table><tbody><tr><th>Ключ</th><th>Задача</th><th>Статус</th><th>Комментарии</th></tr>
      ${q.data.tracker.map((i) => html`<tr key=${i.key}><td>${i.key}</td><td><b>${i.title}</b><div class="small muted pre">${i.description}</div></td><td><${Chip}>${i.status}<//></td><td class="small">${i.comments.map((cm, n) => html`<div key=${n}>${cm.text}</div>`)}</td></tr>`)}</tbody></table></div>` : html`<${Empty}>Задач нет.<//>`}
      <div class="card"><h3>Завести задачу в трекере</h3><div class="row"><${Field} label="Ключ"><${TextInput} draft=${f.key} placeholder="DEMO-1" /><//><div class="grow"><${Field} label="Заголовок"><${TextInput} wide draft=${f.title} placeholder="Заголовок" /><//></div></div>
        <${Field} label="Описание"><${TextArea} draft=${f.desc} placeholder="Описание задачи, как его написал бы человек" /><//>
        <div class="row" style="margin-top:8px"><${Act} cls="primary" path="/sim/tracker" body=${() => ({ key: f.key.value.trim(), title: f.title.value, description: f.desc.value, projectId: P })} ok="Задача заведена, ПМ уведомлён" then=${() => { f.key.reset(''); f.title.reset(''); f.desc.reset(''); }}>Завести и сообщить ПМ<//></div></div><//>`;
}
function SimReply({ m }) {
  const t = useDraft('');
  const d = m.decision;
  return html`<${MsgHead} m=${m} /><${MsgText} m=${m} />
    ${d && d.status === 'awaiting' ? html`<div class="row">Быстрый ответ:${d.options.map((o) => html`<button key=${o.key} onClick=${() => t.set(`Вариант ${o.key}. `)}>${o.key}: ${o.label}</button>`)}</div>` : null}
    <${TextArea} draft=${t} placeholder=${`Ответ от имени: ${persona(m.personaId)?.name}`} />
    <div class="row" style="margin-top:8px"><${Act} cls="primary" path="/sim/reply" body=${() => ({ messageId: m.id, text: t.value })} ok="Ответ доставлен" then=${() => t.reset('')}>Ответить<//></div>`;
}

// ------------------------------------------------------------------ the guard's check log
const AXES = [['action', 'Действие'], ['place', 'Место'], ['reversibility', 'Обратимость'], ['scope', 'Охват']];
/** What became of a command (guard=table), as a chip of its log row; `shadow` shows nothing. */
const DECISION_RU = { pending: ['решение не записано', 'warn'], run: ['выполнена', 'ok'], run_review: ['выполнена, на проверку', 'warn'], ask_owner: ['остановлена', 'bad'], refuse: ['не выполнена', 'bad'], passed_once: ['по разрешению «один раз»', 'acc'], passed_task: ['по разрешению «на задачу»', 'acc'] };
const CARD_STATUS_RU = { open: 'ждёт ответа', once: 'разрешено один раз', task: 'разрешено на задачу', always: 'разрешено всегда', rejected: 'отклонено' };
const BY_RU = { parser: 'парсер', model: 'служебная модель' };

/** The cards of stopped commands: the owner answers here, with the buttons the server says the card offers. */
function GuardCards() {
  const [all, setAll] = useState(false);
  const q = useQuery(pq('/guard/cards', all ? 'status=all' : ''), { kinds: ['project', 'meta'], match: (it) => inProject(P)(it) && (it.kind !== 'meta' || it.id === 'guard-cards') });
  const D = q.data;
  if (!D || (D.mode !== 'table' && !D.cards.length && !all)) return null;
  const open = D.cards.filter((c) => c.status === 'open').length;
  return html`<${Section} title="Остановленные команды" count=${open}>
    <div class="row"><button class=${all ? '' : 'primary'} onClick=${() => setAll(false)}>ждут ответа</button><button class=${all ? 'primary' : ''} onClick=${() => setAll(true)}>и решённые</button></div>
    <${Cards} items=${D.cards} cls="card guard-card" empty="Остановленных команд нет." render=${(c) => html`<${GuardCard} c=${c} />`} />
  <//>`;
}
function GuardCard({ c }) {
  const comment = useDraft('');
  const o = c.options ?? {};
  const press = (action, extra = {}) => ({ action, ...extra });
  const parts = (c.parts ?? []).filter((p) => p.class === c.class);
  return html`<div class="row"><b>№${c.id}</b><${Chip} cls=${c.status === 'open' ? 'bad' : c.status === 'rejected' ? '' : 'ok'}>${CARD_STATUS_RU[c.status] ?? c.status}<//>${c.stops > 1 ? html`<span class="muted small">остановлена ${c.stops} раза</span>` : null}<span class="grow"></span><span class="muted small">${date(c.createdAt)}</span></div>
    <div class="small"><b>${c.agent}</b> <span class="muted">${c.role}</span>${c.task ? html` · задача <a href=${`#task/${c.task.id}`}>${c.task.title}</a>` : html` · <span class="muted">без задачи</span>`}${c.hosts?.length ? html` · хост ${c.hosts.join(', ')}` : null}${c.repo ? html` · репозиторий ${c.repo}` : null}</div>
    <code class="cmd">${c.command}</code>
    <div class="row small"><${Chip} cls=${c.class === 'unknown' ? 'warn' : 'bad'}>${c.class}<//><span class="muted">класс дал: ${BY_RU[c.classBy] ?? c.classBy}${c.classBy === 'model' ? ` (парсер: ${c.parserClass})` : ''}</span></div>
    ${parts.length ? html`<div class="small muted">${parts.map((p, i) => html`<div key=${i}>${AXES.map(([k, t]) => `${t.toLowerCase()}: ${p.axes?.[k] ?? '—'}`).join(', ')}</div>`)}</div>` : null}
    ${c.description ? html`<div class="small">Объяснение агента: ${c.description}</div>` : null}
    ${c.explanation ? html`<div class="guard-opinion small"><div class="muted">мнение модели${c.explainModel ? ` (${c.explainModel})` : ''}, на решение не влияет</div>${c.explanation}</div>` : null}
    ${c.comment && c.status !== 'open' ? html`<div class="small">Комментарий: ${c.comment}</div>` : null}
    ${c.status === 'open' ? html`<div class="row" style="margin-top:6px">
        ${o.once ? html`<${Act} cls="primary" path=${`/guard/cards/${c.id}/press`} body=${press('once')} ok="Разрешено один раз">Один раз<//>` : null}
        ${o.task ? html`<${Act} path=${`/guard/cards/${c.id}/press`} body=${press('task')} ok="Разрешено на задачу">На задачу<//>` : null}
        ${o.always ? html`<${Act} path=${`/guard/cards/${c.id}/press`} body=${press('always')} ok=${`«${c.class}» разрешено всегда`} confirm=${`Разрешать всегда класс «${c.class}»? Для всех ролей это будет уровень 3: такие команды пойдут сразу, тебе придёт только выборка. Уровень проекта может это только ужесточить.`}>Разрешать всегда<//>` : null}
        <${Act} path=${`/guard/cards/${c.id}/explain`} body=${{}} ok="Мнение модели получено">Объяснить<//>
        ${!o.task ? html`<span class="muted small">${c.onlyOnce ? 'для этого класса доступно только «один раз»' : 'нет открытой задачи: «на задачу» недоступно'}</span>` : null}</div>
      <div class="row"><${TextInput} wide draft=${comment} placeholder="Комментарий агенту, если отклоняешь" />
        <${Act} cls="danger" path=${`/guard/cards/${c.id}/press`} body=${() => press('reject', { comment: comment.value.trim() || null })} ok="Отклонено" then=${() => comment.reset('')}>Отклонить<//></div>` : null}`;
}
function GuardLog() {
  const [klass, setKlass] = useState(''); const [agentF, setAgentF] = useState(''); const [flag, setFlag] = useState('');
  const url = pq('/guard', [klass && `class=${encodeURIComponent(klass)}`, agentF && `agent=${encodeURIComponent(agentF)}`, flag && `${flag}=1`].filter(Boolean).join('&'));
  // the log grows with every command of an agent: read again now and then (an unchanged log answers 304); a "reviewed" mark comes as a change
  const q = useQuery(url, { kinds: ['project', 'meta'], match: (it) => inProject(P)(it) && (it.kind !== 'meta' || it.id === 'guard') });
  const [older, setOlder] = useState({ items: [], next: undefined });
  // once older pages are open the first page holds still: a refresh would push rows into the gap between them
  useEffect(() => { if (older.items.length) return undefined; const t = setInterval(() => q.reload(), 10_000); return () => clearInterval(t); }, [url, older.items.length > 0]);
  useEffect(() => setOlder({ items: [], next: undefined }), [url]);
  const D = q.data;
  if (!D) return html`<h1>Журнал команд</h1><${Loading} />`;
  const order = D.strictness ?? D.classes;
  const tone = (k) => { const i = order.indexOf(k); return i <= order.indexOf('repo.write') ? 'ok' : i <= order.indexOf('repo.write.bulk') ? 'warn' : 'bad'; };
  const total = Object.values(D.counts).reduce((a, b) => a + b, 0);
  const seen = new Set(D.items.map((x) => x.id));
  const rows = [...D.items, ...older.items.filter((x) => !seen.has(x.id))];
  const next = older.next === undefined ? D.next : older.next;
  const more = async () => { const r = await get(`${url}&cursor=${encodeURIComponent(next)}`); setOlder((o) => ({ items: [...o.items, ...r.items], next: r.next })); };
  return html`<h1>Журнал команд</h1>
    <p class="muted">Команды агентов в рабочих копиях классифицируются и записываются, секреты замаскированы до записи. В режиме current ничего не блокируется; в режиме table команда уровня 1 останавливается до выполнения и ждёт твоего ответа на карточке. Здесь последние 30 дней. Уровень — что решает <a href="#classes">таблица классов</a>: 2 — строка на проверку, 3 — иногда попадает в выборку.</p>
    <${GuardCards} />
    <h2>Журнал</h2>
    <div class="row">${[['', 'все строки'], ['review', `на проверку (${D.flags?.review ?? 0})`], ['sample', `в выборке (${D.flags?.sample ?? 0})`]].map(([f, label]) => html`<button key=${f} class=${f === flag ? 'primary' : ''} onClick=${() => setFlag(f)}>${label}</button>`)}</div>
    <div class="row">${[['', `Все (${total})`], ...order.filter((k) => D.counts[k]).map((k) => [k, `${k} (${D.counts[k]})`])].map(([k, label]) => html`<button key=${k} class=${k === klass ? 'primary' : ''} onClick=${() => setKlass(k)}>${label}</button>`)}
      <span class="grow"></span><select value=${agentF} onChange=${(e) => setAgentF(e.currentTarget.value)}><option value="">все агенты</option>${D.agents.map((a) => html`<option key=${a.id} value=${a.id}>${a.alias}</option>`)}</select></div>
    ${rows.length ? rows.map((r) => html`<details key=${r.id} class="card guard-row"><summary>
        <div class="row"><span class="muted small">${date(r.at)}</span><b>${r.agent}</b><span class="muted small">${r.role}</span><${Chip} cls=${tone(r.class)}>${r.class}<//>
          ${r.level ? html`<${Chip} cls=${LEVEL_TONE[r.level]} title=${LEVEL_RU[r.level]}>уровень ${r.level}<//>` : null}${r.level === 2 ? html`<${Chip} cls="warn">на проверку<//>` : null}${r.sample ? html`<${Chip} cls="acc">в выборке<//>` : null}
          ${r.source === 'parser' && DECISION_RU[r.decision] ? html`<${Chip} cls=${DECISION_RU[r.decision][1]}>${DECISION_RU[r.decision][0]}<//>` : null}
          ${r.level === 2 || r.sample ? (r.reviewedAt ? html`<span class="muted small" title=${r.reviewedBy ?? ''}>проверено ${date(r.reviewedAt)}</span>` : html`<${Act} path=${`/guard/checks/${r.id}/reviewed`} body=${{ reviewed: true }} ok="Отмечено">Проверено<//>`) : null}</div>
        <code class="cmd">${r.command}</code>${r.why ? html`<div class="small muted">${r.why}</div>` : null}</summary>
      <div class="scroll"><table class="small"><tbody><tr><th>Часть</th>${AXES.map(([, t]) => html`<th key=${t}>${t}</th>`)}<th>Класс</th><th>Причина</th></tr>
        ${r.parts.map((p, i) => html`<tr key=${i}><td><code class="cmd">${p.text}</code></td>${AXES.map(([k]) => html`<td key=${k}>${p.axes[k] ?? '—'}</td>`)}<td><${Chip} cls=${tone(p.class)}>${p.class}<//></td><td>${p.why}</td></tr>`)}</tbody></table></div></details>`)
      : html`<${Empty}>${klass || agentF || flag ? 'По этому отбору команд нет.' : 'Команд пока не было: журнал пишется, когда агент работает в рабочей копии.'}<//>`}
    ${next ? html`<button class="more" onClick=${more}>Показать ещё</button>` : null}`;
}

// ------------------------------------------------------------------ the guard's class table
/** When the PMs get the guard's daily digest. */
function DigestAt({ at }) {
  const t = useDraft(at ?? '19:00');
  return html`<div class="row small">Сводка связиста для PM каждый день в <input type="time" value=${t.value} onInput=${(e) => t.set(e.currentTarget.value)} data-dirty=${t.dirty ? '1' : null} />
    <${Act} path="/guard/digest" body=${() => (/^\d\d:\d\d$/.test(t.value) ? { at: t.value } : false)} ok="Время сводки сохранено">Сохранить<//><span class="muted">по времени сервера</span></div>`;
}
const LEVEL_RU = { 1: 'карточка на каждую команду', 2: 'сразу, строка в журнале на проверку', 3: 'сразу, выборочная проверка' };
const LEVEL_TONE = { 1: 'bad', 2: 'warn', 3: 'ok' };
const span = ([lo, hi]) => Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
const lines = (s) => s.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean);

function ClassTable() {
  const q = useQuery(pq('/guard/table'), { kinds: ['meta', 'project'], match: (it) => inProject(P)(it) && (it.kind !== 'meta' || it.id === 'guard-table'), throttle: 500 });
  if (!q.data) return html`<h1>Таблица классов</h1><${Loading} />`;
  const T = q.data; const here = project()?.name ?? 'этом проекте';
  const stored = (k, r) => T.levels.find((x) => x.klass === k && x.role === r)?.level ?? 1;
  const own = (k, r) => T.projectLevels.find((x) => x.klass === k && x.role === r)?.level ?? null;
  const setLevel = (body, ok) => act('POST', '/guard/levels', body).then(() => toast(ok), () => {});
  const setAlways = (k, on, el) => {
    if (on && !window.confirm(`Разрешать всегда «${k}»? Для всех ролей это будет уровень 3: команды идут сразу, тебе приходит только выборка. Уровень проекта может это только ужесточить.`)) { if (el) el.checked = false; return; }
    act('POST', '/guard/allow-always', { klass: k, on }).then(() => toast(on ? `«${k}»: разрешено всегда` : `«${k}»: как в таблице`), () => {});
  };
  return html`<h1>Таблица классов</h1>
    <p class="muted">Что связист решил бы для команды каждого класса. Уровень 1: карточка на каждую команду. Уровень 2: команда идёт сразу, строка журнала помечается «на проверку». Уровень 3: идёт сразу, ${Math.round(T.sample.rate * 100)}% строк попадают в выборку, не больше ${T.sample.cap} в день на всю aya (сегодня ${T.sample.today}).</p>
    <p class="muted">В режиме current ничего не блокируется, уровень только пишется в журнал; в режиме table по нему решается, идёт ли команда сразу. Общий уровень действует во всех проектах; для проекта «${here}» можно задать свой, он важнее общего. Роль без настройки получает 1.</p>
    <${DigestAt} at=${T.digestAt} />
    <div class="card scroll"><table class="small"><tbody>
      <tr><th>Класс</th><th title="Уровень 3 для всех ролей; уровень проекта может только ужесточить">Разрешать всегда</th>${T.roles.map((r) => html`<th key=${r}>${r}<div class="muted small">общий / в проекте</div></th>`)}</tr>
      ${T.rows.map((row) => html`<tr key=${row.klass}>
        <td><b>${row.klass}</b>${row.fixed ? html`<div class="muted small">${row.fixed}</div>` : null}</td>
        <td>${row.allowAlwaysAllowed ? html`<label class="inline"><input type="checkbox" checked=${row.allowAlways} onChange=${(e) => setAlways(row.klass, e.currentTarget.checked, e.currentTarget)} /> всегда</label>` : html`<span class="muted small">недоступно</span>`}</td>
        ${T.roles.map((r) => { const eff = T.effective[r]?.[row.klass] ?? 1; const fixed = row.range[0] === row.range[1]; return html`<td key=${r}>
          ${fixed ? html`<span class="muted small">всегда ${row.range[0]}</span>` : html`<div class="row" style="gap:4px;flex-wrap:nowrap">
            <select title="Общий уровень" value=${String(stored(row.klass, r))} onChange=${(e) => setLevel({ klass: row.klass, role: r, level: Number(e.currentTarget.value) }, 'Уровень изменён')}>${span(row.range).map((n) => html`<option key=${n} value=${String(n)}>${n}</option>`)}</select>
            <select title=${`В проекте «${here}»`} value=${String(own(row.klass, r) ?? '')} onChange=${(e) => setLevel({ klass: row.klass, role: r, level: e.currentTarget.value ? Number(e.currentTarget.value) : null, projectId: P }, 'Уровень проекта изменён')}>${[['', 'как общий'], ...span(row.range).map((n) => [String(n), String(n)])].map(([v, t]) => html`<option key=${v} value=${v}>${t}</option>`)}</select></div>`}
          <div><${Chip} cls=${LEVEL_TONE[eff]} title=${LEVEL_RU[eff]}>итог ${eff}<//></div></td>`; })}</tr>`)}
    </tbody></table></div>
    <${Section} title=${`Прод-хосты проекта «${here}»`} count=${T.prodHosts.length}>
      <p class="muted">Чтение под /var/log и в папках проекта — prod.read; перезапуск перечисленных сервисов — prod.change; путь или сервис вне списков — неизвестный класс. Прод-хост другого проекта здесь неизвестен.</p>
      ${T.prodHosts.map((h) => html`<${ProdHostCard} key=${h.id} h=${h} />`)}
      <${ProdHostForm} /><//>
    <${Section} title="Внешние хосты из списка (ext.listed)" count=${T.listedHosts.length}>
      <p class="muted">Чтение с этих хостов — ext.read, остальные внешние — ext.read.other. Хост совпадает только целиком: без порта, регистра и точки в конце, поддомены не входят.</p>
      <div class="card">${T.listedHosts.map((h) => html`<div class="row" key=${h.id}><code>${h.host}</code><${Chip} cls=${h.projectId ? 'acc' : ''}>${h.projectId ? 'этот проект' : 'все проекты'}<//><span class="grow"></span>
        <${Act} method="DELETE" path=${`/guard/listed-hosts/${h.id}`} ok="Убрано из списка" confirm=${`Убрать ${h.host} из списка${h.projectId ? ' проекта' : ' для всех проектов'}?`}>Убрать<//></div>`)}</div>
      <${ListedHostForm} /><//>`;
}

function ProdHostCard({ h }) {
  const [edit, setEdit] = useState(false);
  if (edit) return html`<${ProdHostForm} h=${h} done=${() => setEdit(false)} />`;
  return html`<div class="card"><div class="row"><b><code>${h.host}</code></b><span class="grow"></span><button onClick=${() => setEdit(true)}>Изменить</button>
      <${Act} cls="danger" method="DELETE" path=${`/guard/prod-hosts/${h.id}`} ok="Хост убран" confirm=${`Убрать прод-хост ${h.host} из проекта?`}>Убрать<//></div>
    <div class="small">Папки: ${h.folders.length ? h.folders.map((f) => html`<code key=${f}>${f}</code> `) : html`<span class="muted">нет</span>`}</div>
    <div class="small">Сервисы: ${h.services.length ? h.services.map((s) => html`<code key=${s}>${s}</code> `) : html`<span class="muted">нет</span>`}</div></div>`;
}

function ProdHostForm({ h, done }) {
  const host = useDraft(h?.host ?? ''); const folders = useDraft((h?.folders ?? []).join('\n')); const services = useDraft((h?.services ?? []).join('\n'));
  const body = () => (host.value.trim() ? { id: h?.id ?? null, projectId: P, host: host.value.trim(), folders: lines(folders.value), services: lines(services.value) } : false);
  return html`<div class="card row top"><${Field} label="Хост"><${TextInput} draft=${host} placeholder="203.0.113.10 или app.example.com" /><//>
    <${Field} label="Папки проекта (по строке)"><textarea rows="2" value=${folders.value} onInput=${(e) => folders.set(e.currentTarget.value)} placeholder="/srv/orders"></textarea><//>
    <${Field} label="Сервисы (по строке)"><textarea rows="2" value=${services.value} onInput=${(e) => services.set(e.currentTarget.value)} placeholder="orders-api"></textarea><//>
    <${Act} cls="primary" path="/guard/prod-hosts" body=${body} ok=${h ? 'Сохранено' : 'Хост добавлен'} then=${() => { if (done) done(); else { host.reset(''); folders.reset(''); services.reset(''); } }}>${h ? 'Сохранить' : 'Добавить прод-хост'}<//>
    ${done ? html`<button onClick=${done}>Отмена</button>` : null}</div>`;
}

function ListedHostForm() {
  const host = useDraft(''); const [scope, setScope] = useState('project');
  return html`<div class="card row"><${Field} label="Хост"><${TextInput} draft=${host} placeholder="status.example.com" /><//>
    <${Field} label="Для кого"><select value=${scope} onChange=${(e) => setScope(e.currentTarget.value)}><option value="project">этот проект</option><option value="all">все проекты</option></select><//>
    <${Act} cls="primary" path="/guard/listed-hosts" body=${() => (host.value.trim() ? { host: host.value.trim(), projectId: scope === 'all' ? null : P } : false)} ok="Хост в списке" then=${() => host.reset('')}>Добавить<//></div>`;
}

const VIEWS = { classes: ClassTable, overview: Overview, inbox: Inbox, decisions: Decisions, messages: Messages, tasks: Tasks, team: Team, style: Style, autonomy: Autonomy, knowledge: Knowledge, feed: Feed, guard: GuardLog, world: World, goal: GoalPage, decision: DecisionPage, task: TaskPage, thread: ThreadPage };

connect();
render(html`<${App} />`, document.getElementById('root'));
