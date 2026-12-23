// aya: the console's panel of compressed memory. One section (the project's memory or an agent's own): the status
// line with sizes and «compress now», the raw journal, the rules (the one-time review, then «убрать»), the topics with
// pins, the tail, the versions with a diff and «вернуть», the log of changes, the disputes. And the knowledge page's
// block: the settings and a size report per section. The parts of the console it is drawn with come from app.js.

import { useState } from 'preact/hooks';
import { act, get, toast } from './api.js';
import { release, useQuery } from './store.js';

const STATUS = { none: ['', 'сжатия ещё не было: память видна целиком'], review: ['warn', 'ждёт просмотра правил'], live: ['ok', 'сжата'], failing: ['bad', 'сжатие не принимается'] };
const KIND = { removed: 'убрано', resolved: 'противоречие разрешено', merged: 'слито', disputed: 'спорно' };
const VSTATUS = { proposed: ['warn', 'предложена'], live: ['ok', 'живая'], rejected: ['bad', 'отклонена'], superseded: ['', 'прежняя'] };
const BY = { model: 'проход', owner: 'ты', restore: 'возврат' };
const when = (iso) => (iso ? new Date(iso).toLocaleString('ru', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—');
const n = (x) => (x ?? 0).toLocaleString('ru');

/** A snapshot as lines, the way the agents see it: body topics, then index lines, then the full texts of the index. */
export function snapshotLines(topics) {
  const live = (topics || []).filter((t) => !t.redirectTo).slice().sort((a, b) => (a.slug < b.slug ? -1 : 1));
  const out = [];
  for (const t of live.filter((x) => x.place === 'body')) out.push(`### ${t.title} (${t.slug})`, ...t.text.split('\n'), '');
  for (const t of live.filter((x) => x.place === 'index')) out.push(`- ${t.slug}: ${t.title} — ${t.summary}`);
  for (const t of live.filter((x) => x.place === 'index')) out.push('', `[${t.slug}]`, ...t.text.split('\n'));
  return out;
}
/** A line diff of two texts: [kind, line] with kind ' ', '+' or '-'. Long texts fall back to a plain before/after. */
export function lineDiff(a, b) {
  if (a.length * b.length > 4_000_000) return [...a.map((l) => ['-', l]), ...b.map((l) => ['+', l])];
  const m = a.length; const k = b.length; const L = Array.from({ length: m + 1 }, () => new Uint32Array(k + 1));
  for (let i = m - 1; i >= 0; i--) for (let j = k - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = []; let i = 0; let j = 0;
  while (i < m && j < k) { if (a[i] === b[j]) { out.push([' ', a[i]]); i++; j++; } else if (L[i + 1][j] >= L[i][j + 1]) out.push(['-', a[i++]]); else out.push(['+', b[j++]]); }
  while (i < m) out.push(['-', a[i++]]); while (j < k) out.push(['+', b[j++]]);
  return out;
}

export function memoryUi({ html, Act, Card, Section, Chip, Empty, Loading, TextArea, TextInput, useDraft, Field }) {
  const matchOf = (scope, id) => (it) => (it.kind === 'meta' ? it.id === 'memory' || String(it.id || '').startsWith('memory.') || it.id === 'quota.hold' : it.kind === scope && (!it.id || it.id === id));

  /** One section of memory, all of it. `journalSave(text)` → [method, path, body]. */
  function MemoryPanel({ scope, id, text, placeholder, journalSave }) {
    const url = `/memory/${scope}/${id}`;
    const q = useQuery(url, { kinds: ['meta', 'project', 'agent'], match: matchOf(scope, id) });
    if (!q.data) return html`<div class="card"><${Loading} /></div>`;
    const d = q.data; const base = `/memory/${scope}/${id}`;
    return html`<div class="mem">
      <${Card} k=${`${url}:status`} value=${[d.status, d.sizes, d.live, d.blocked, d.running, d.settings.mode, d.section]} render=${() => html`<${Status} d=${d} base=${base} />`} />
      <${Card} k=${`${url}:journal`} value=${d.journal} render=${() => html`<${Journal} d=${d} text=${text} placeholder=${placeholder} save=${journalSave} />`} />
      ${d.status === 'review' || d.rules.length || d.conflicts.length ? html`<${Card} k=${`${url}:rules`} value=${[d.rules, d.conflicts, d.status]} render=${() => html`<${Rules} d=${d} base=${base} />`} />` : null}
      ${d.status === 'review' && d.proposed ? html`<div class="card"><details><summary>Темы предложенной версии (${d.proposed.topics.length})</summary>${d.proposed.topics.map((t) => html`<${TopicView} key=${t.slug} t=${t} />`)}</details></div>` : null}
      ${d.topics.length ? html`<${Card} k=${`${url}:topics`} value=${d.topics} render=${() => html`<${Topics} d=${d} base=${base} />`} />` : null}
      ${d.live && d.tail.length ? html`<div class="card"><details><summary>Новые записи с последнего сжатия (${d.tail.length}, ${n(d.sizes.tailChars)} знаков)</summary><p class="muted small">Агенты получают их в начале новой сессии, до следующего сжатия.</p><div class="pre small">${d.tail.map((e) => e.text).join('\n')}</div></details></div>` : null}
      ${d.live || d.proposed ? html`<div class="card"><${Lazy} summary="Версии" render=${() => html`<${Versions} base=${base} scope=${scope} id=${id} current=${d.live?.id} />`} /><${Lazy} summary="Что сжатие убрало и слило" render=${() => html`<${Changes} base=${base} scope=${scope} id=${id} />`} /></div>` : null}
    </div>`;
  }
  /** A fold whose content is read only once it is opened. */
  function Lazy({ summary, render: draw }) {
    const [open, setOpen] = useState(false);
    return html`<details onToggle=${(e) => setOpen(e.currentTarget.open)} data-form=${open ? 'open' : null}><summary>${summary}</summary>${open ? draw() : null}</details>`;
  }
  /** An agent's memory in its fold: read only when opened. */
  function MemoryFold({ scope, id, summary, journalSave, placeholder }) {
    return html`<${Lazy} summary=${summary} render=${() => html`<${MemoryPanel} scope=${scope} id=${id} placeholder=${placeholder} journalSave=${journalSave} />`} />`;
  }

  function Status({ d, base }) {
    const s = d.sizes; const [cls, label] = STATUS[d.status] || STATUS.none; const full = d.settings.mode === 'full';
    const warnings = [...(d.live?.notes || []), ...(d.section.fails >= 2 ? [`проходов отклонено подряд: ${d.section.fails}`] : [])];
    return html`<div class="row"><${Chip} cls=${cls}>${full ? 'режим full: память видна целиком' : label}<//>
      ${d.live ? html`<span class="small muted">версия от ${when(d.live.createdAt)}</span>` : null}<span class="grow"></span>
      ${d.running ? html`<span class="small muted">сжатие идёт…</span>` : null}
      <${Act} path=${`${base}/compress`} body=${{}} disabled=${!!d.blocked} title=${d.blocked || 'Сжать раздел сейчас, не дожидаясь ночи'} then=${(r) => toast(r.status === 'live' ? 'Сжато' : r.status === 'proposed' ? 'Сжато: посмотри правила' : `Не принято: ${r.reason || r.status}`)}>Сжать сейчас<//></div>
      <div class="small muted" style="margin-top:6px">Основное: ${n(s.bodyChars)} из ${n(s.bodyMax)} знаков · правила: ${n(s.rulesChars)} знаков · тем: ${s.topics}, в индексе ${s.indexCount} из ${s.indexMax} · новых записей: ${s.tailEntries} (${n(s.tailChars)} знаков) · журнал: ${n(s.journalChars)} знаков${d.spentToday ? ` · сегодня $${d.spentToday.toFixed(2)}` : ''}</div>
      ${warnings.length ? html`<div class="row" style="margin-top:6px">${warnings.map((w) => html`<${Chip} key=${w} cls="warn">${w}<//>`)}</div>` : null}
      ${d.section.withdrawn.length ? html`<div class="small muted" style="margin-top:6px">Снятых тобой записей ждёт следующего сжатия: ${d.section.withdrawn.length}</div>` : null}
      ${d.blocked && !full ? html`<div class="small muted" style="margin-top:4px">Сейчас сжать нельзя: ${d.blocked}</div>` : null}`;
  }

  function Journal({ d, text, placeholder, save }) {
    const draft = useDraft(d.journal);
    const [method, path, body] = save(draft.value);
    return html`<p class="muted small">${text || 'Журнал памяти: записи агентов как есть. Сжатие его не переписывает; что ты отсюда уберёшь, следующее сжатие уберёт и из тем.'}</p>
      <${TextArea} draft=${draft} placeholder=${placeholder || 'Память пуста'} sizeKey=${`mem:${d.scope}:${d.id}`} />
      <${Act} method=${method} path=${path} body=${body} ok="Память сохранена" then=${() => draft.reset(draft.value)}>Сохранить<//>`;
  }

  function RuleLine({ r, review }) {
    const [edit, setEdit] = useState(false); const draft = useDraft(r.text);
    if (edit) return html`<div class="row"><div class="grow"><${TextInput} wide draft=${draft} /></div><${Act} method="PATCH" path=${`/memory-rules/${r.id}`} body=${() => ({ text: draft.value })} ok="Правило поправлено" then=${() => setEdit(false)}>Сохранить<//><button onClick=${() => setEdit(false)}>Отмена</button></div>`;
    return html`<div class="row top"><div class="grow">${r.text}${r.origin === 'owner' ? html` <${Chip}>твоё<//>` : null}</div>
      ${review ? html`<button onClick=${() => setEdit(true)}>Править</button>` : null}
      <${Act} method="PATCH" path=${`/memory-rules/${r.id}`} body=${{ status: 'removed' }} ok="Правило убрано" title="Запись, из которой оно взято, снова попадёт в новые записи">Убрать<//></div>`;
  }
  function Rules({ d, base }) {
    const review = d.status === 'review'; const add = useDraft('');
    return html`<b>Правила</b>
      <p class="muted small">${review ? 'Первое сжатие предложило правила: их агенты будут видеть дословно в начале каждой сессии. Поправь, убери лишнее, добавь своё и подтверди. Пока ты не подтвердил, память видна агентам по-старому, целиком.' : 'Правила раздела: агенты видят их дословно. Новые правила из записей утверждаются сразу; лишнее убери.'}</p>
      ${d.rules.length ? d.rules.map((r) => html`<${RuleLine} key=${r.id} r=${r} review=${review} />`) : html`<${Empty}>Правил нет.<//>`}
      ${d.conflicts.map((c) => html`<div key=${c.id} class="quote small"><div>Новая запись противоречит правилу «${c.old}». Предлагается: «${c.text}»</div>
        <div class="row" style="margin-top:6px"><${Act} path=${`/memory-rules/${c.id}/conflict`} body=${{ accept: true }} ok="Правило заменено">Заменить<//><${Act} path=${`/memory-rules/${c.id}/conflict`} body=${{ accept: false }} ok="Оставлено прежнее">Оставить прежнее<//></div></div>`)}
      <div class="row" style="margin-top:8px"><div class="grow"><${TextInput} wide draft=${add} placeholder="Своё правило для этого раздела" /></div><${Act} path=${`${base}/rules`} body=${() => (add.value.trim() ? { text: add.value.trim() } : false)} ok="Правило добавлено" then=${() => add.reset('')}>Добавить<//></div>
      ${review ? html`<div class="row" style="margin-top:8px"><${Act} cls="primary" path=${`${base}/rules/review`} body=${{}} ok="Правила подтверждены: сжатая память включена">Подтвердить правила<//><span class="small muted">Если версии больше суток, перед включением она сожмётся ещё раз.</span></div>` : null}`;
  }

  function TopicView({ t, children }) {
    return html`<details class="mem-topic"><summary><b>${t.title}</b> <span class="muted small">${t.slug}</span>${t.pin ? html` <${Chip} cls="acc">закреплено<//>` : null}${t.disputed && !t.disputed.answer ? html` <${Chip} cls="warn">спорно<//>` : null}${t.place === 'index' ? html` <span class="small muted">— ${t.summary}</span>` : null}</summary>
      <div class="pre small">${t.text}</div>${children}</details>`;
  }
  function Dispute({ t, base }) {
    const note = useDraft(''); const dd = t.disputed;
    if (dd.answer) return html`<div class="small muted">Твой ответ (${dd.answer.choice === 'both' ? 'обе' : dd.answer.choice.toUpperCase()}) применится при следующем сжатии.</div>`;
    const answer = (choice) => html`<${Act} path=${`${base}/disputes/${t.slug}/answer`} body=${() => ({ choice, note: note.value })} ok="Ответ записан">${choice === 'both' ? 'Верны обе' : `Верна ${choice.toUpperCase()}`}<//>`;
    return html`<div class="quote small"><div><b>${dd.question}</b></div><div>A: ${dd.a.text}</div><div>B: ${dd.b.text}</div>
      <div class="row" style="margin-top:6px"><div class="grow"><${TextInput} wide draft=${note} placeholder="Пояснение, если нужно" /></div>${answer('a')}${answer('b')}${answer('both')}</div></div>`;
  }
  function Topics({ d, base }) {
    const body = d.topics.filter((t) => t.place === 'body'); const index = d.topics.filter((t) => t.place === 'index');
    const pin = (t) => html`<label class="inline small">Закрепить:<select value=${t.pin || ''} onChange=${(e) => act('POST', `${base}/topics/${t.slug}/pin`, { pin: e.currentTarget.value || null }).then(() => toast('Закрепление изменено'), () => {}).finally(release)}>
      <option value="">нет</option><option value="body">в основном</option><option value="index">в индексе</option></select></label>`;
    const list = (ts) => ts.map((t) => html`<${TopicView} key=${t.slug} t=${t}><div class="row" style="margin-top:4px">${pin(t)}</div>${t.disputed ? html`<${Dispute} t=${t} base=${base} />` : null}<//>`);
    return html`<b>Основное</b> <span class="small muted">${n(d.sizes.bodyChars)} знаков: агенты видят целиком</span>${body.length ? list(body) : html`<${Empty}>Нет.<//>`}
      <div style="margin-top:10px"><b>Темы</b> <span class="small muted">агенты видят по строке и читают целиком по запросу</span></div>${index.length ? list(index) : html`<${Empty}>Нет.<//>`}
      ${d.redirects.length ? html`<div class="small muted" style="margin-top:6px">Слиты: ${d.redirects.map((r) => `${r.from} → ${r.to}`).join(', ')}</div>` : null}`;
  }

  function Versions({ base, scope, id, current }) {
    const q = useQuery(`${base}/versions`, { kinds: ['meta'], match: matchOf(scope, id) });
    const [diff, setDiff] = useState(null);
    if (!q.data) return html`<${Loading} />`;
    const compare = async (v) => {
      const [a, b] = await Promise.all([get(`${base}/versions/${v.id}`), current ? get(`${base}/versions/${current}`) : Promise.resolve({ snapshot: { topics: [] } })]);
      setDiff({ id: v.id, lines: lineDiff(snapshotLines(a.snapshot.topics), snapshotLines(b.snapshot.topics)) });
    };
    return html`<div class="scroll"><table><tbody><tr><th>Когда</th><th>Чья</th><th>Статус</th><th>Тем</th><th>Основное</th><th>$</th><th></th></tr>
      ${q.data.versions.map((v) => { const [cls, label] = VSTATUS[v.status] || ['', v.status]; return html`<tr key=${v.id}><td>${when(v.createdAt)}</td><td>${BY[v.by] || v.by}</td>
        <td><${Chip} cls=${cls}>${label}<//>${v.rejectReason ? html`<div class="small muted">${v.rejectReason.slice(0, 200)}</div>` : null}${v.notes?.length ? html`<div class="small muted">${v.notes.join('; ')}</div>` : null}</td>
        <td>${v.topics}</td><td>${n(v.bodyChars)}</td><td>${v.costUsd ? v.costUsd.toFixed(2) : ''}</td>
        <td>${v.status !== 'rejected' && v.id !== current ? html`<button onClick=${() => compare(v).catch((e) => toast(e.message))}>Сравнить с живой</button>` : null}
          ${v.status === 'superseded' ? html`<${Act} path=${`${base}/versions/${v.id}/restore`} body=${{}} confirm="Вернуть эту версию? Текущая станет прежней, закрепления сохранятся." ok="Версия возвращена">Вернуть<//>` : null}</td></tr>`; })}
    </tbody></table></div>
    ${diff ? html`<div class="card small"><div class="row"><b>Отличия от живой версии</b><span class="grow"></span><button onClick=${() => setDiff(null)}>Скрыть</button></div>
      <pre class="diff">${diff.lines.filter(([k], i, all) => k !== ' ' || all.slice(Math.max(0, i - 2), i + 3).some(([x]) => x !== ' ')).map(([k, l]) => html`<div class=${k === '+' ? 'diff-add' : k === '-' ? 'diff-del' : ''}>${k} ${l}</div>`)}</pre></div>` : null}`;
  }

  function Changes({ base, scope, id }) {
    const q = useQuery(`${base}/changes`, { kinds: ['meta'], match: matchOf(scope, id) });
    if (!q.data) return html`<${Loading} />`;
    if (!q.data.changes.length) return html`<${Empty}>Сжатие пока ничего не убирало и не сливало.<//>`;
    return q.data.changes.map((c) => html`<div key=${c.id} class="quote small"><div class="row"><${Chip}>${KIND[c.kind] || c.kind}<//><b>${c.topic}</b><span class="muted">${when(c.createdAt)}</span><span class="grow"></span>
        ${c.restoredAt ? html`<span class="muted">возвращено ${when(c.restoredAt)}</span>` : c.kind !== 'disputed' ? html`<${Act} path=${`/memory-changes/${c.id}/restore`} body=${{}} confirm="Вернуть это в память? Следующее сжатие не уберёт это снова без новой записи против." ok="Возвращено">Вернуть<//>` : null}</div>
      <div class="muted">${c.reason}</div>
      ${c.kind === 'merged' ? html`<div>→ ${c.after}</div>` : html`<div class="pre diff-del">${c.before}</div>${c.after ? html`<div class="pre diff-add">${c.after}</div>` : null}`}</div>`);
  }

  // ------------------------------------------------------------------ the knowledge page: settings and the report
  function MemoryCompression() {
    const q = useQuery('/memory-report', { kinds: ['meta', 'project', 'agent'], match: (it) => it.kind !== 'meta' || it.id === 'memory' || String(it.id || '').startsWith('memory.') });
    if (!q.data) return html`<${Loading} />`;
    const r = q.data;
    return html`<${Card} k="memory-settings" value=${r.settings} render=${() => html`<${SettingsForm} s=${r.settings} spent=${r.spentToday} />`} />
      <div class="card"><b>Размер памяти по разделам</b>
      ${r.sections.length ? html`<div class="scroll"><table><tbody><tr><th>Раздел</th><th>Состояние</th><th>Основное</th><th>Правила</th><th>Тем</th><th>Новые записи</th><th>Журнал</th><th>Сжато</th><th>$ сегодня</th></tr>
        ${r.sections.map((x) => { const [cls, label] = STATUS[x.status] || STATUS.none; return html`<tr key=${`${x.scope}:${x.id}`}><td>${x.name}</td><td><${Chip} cls=${cls}>${label}<//></td>
          <td class=${x.bodyChars > x.bodyMax ? 'bad' : ''}>${n(x.bodyChars)} / ${n(x.bodyMax)}</td><td>${n(x.rulesChars)}</td><td>${x.topics}${x.indexCount > x.indexMax ? html` <${Chip} cls="warn">индекс ${x.indexCount}/${x.indexMax}<//>` : null}</td>
          <td>${x.tailEntries} (${n(x.tailChars)})</td><td>${n(x.journalChars)}</td><td>${when(x.compressedAt)}</td><td>${x.spentToday ? x.spentToday.toFixed(2) : ''}</td></tr>`; })}
      </tbody></table></div>` : html`<${Empty}>Памяти проектов и агентов пока нет.<//>`}</div>`;
  }
  function SettingsForm({ s, spent }) {
    const f = {
      mode: useDraft(s.mode), compressAt: useDraft(s.compressAt), compressModel: useDraft(s.compressModel), tailMax: useDraft(String(s.tailMax)),
      bodyMaxProject: useDraft(String(s.bodyMaxProject)), bodyMaxAgent: useDraft(String(s.bodyMaxAgent)), indexMax: useDraft(String(s.indexMax)),
      maxUsdPass: useDraft(String(s.maxUsdPass)), maxUsdDay: useDraft(String(s.maxUsdDay)),
    };
    const body = () => ({ mode: f.mode.value, compressAt: f.compressAt.value.trim(), compressModel: f.compressModel.value.trim(), tailMax: Number(f.tailMax.value), bodyMaxProject: Number(f.bodyMaxProject.value), bodyMaxAgent: Number(f.bodyMaxAgent.value), indexMax: Number(f.indexMax.value), maxUsdPass: Number(f.maxUsdPass.value), maxUsdDay: Number(f.maxUsdDay.value) });
    const num = (label, d) => html`<${Field} label=${label}><${TextInput} draft=${d} style="width:7em" /><//>`;
    return html`<b>Настройки сжатия</b>
      <p class="muted small">Раз в сутки aya сжимает память проектов и агентов: правила дословно, основное целиком, остальное строкой в индексе. Память ролей, твои общие правила и выученные правила не сжимаются и видны целиком. Режим full: всё как раньше, память целиком, сжатие не запускается. Потрачено сегодня: $${(spent || 0).toFixed(2)}.</p>
      <div class="row"><${Field} label="Режим"><select value=${f.mode.value} onChange=${(e) => f.mode.set(e.currentTarget.value)} data-dirty=${f.mode.dirty ? '1' : null}><option value="compressed">сжатая</option><option value="full">full: целиком</option></select><//>
        <${Field} label="Сжимать в"><${TextInput} draft=${f.compressAt} style="width:5em" /><//><div class="grow"><${Field} label="Модель (пусто: как у агентов)"><${TextInput} wide draft=${f.compressModel} /><//></div></div>
      <div class="row">${num('Новые записи: сжать досрочно после, знаков', f.tailMax)}${num('Основное проекта, знаков', f.bodyMaxProject)}${num('Основное агента, знаков', f.bodyMaxAgent)}${num('Тем в индексе', f.indexMax)}${num('$ на проход', f.maxUsdPass)}${num('$ в день', f.maxUsdDay)}</div>
      <${Act} method="PUT" path="/memory/settings" body=${body} ok="Настройки сжатия сохранены">Сохранить<//>`;
  }

  return { MemoryPanel, MemoryFold, MemoryCompression };
}
