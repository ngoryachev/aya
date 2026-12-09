// An agent's answer as the agent laid it out: headings, lists, tables, bold and code. Built node by node: nothing in
// the text is treated as markup of the page (no innerHTML), a link is a link only when it is http(s).
import { h } from 'preact';

const inline = (t) => t.split(/(\*\*[^*]+\*\*|`[^`]+`|https?:\/\/[^\s)]+)/).filter(Boolean).map((p) => (
  p.startsWith('**') && p.endsWith('**') && p.length > 4 ? h('b', null, p.slice(2, -2))
    : p.startsWith('`') && p.endsWith('`') && p.length > 2 ? h('code', null, p.slice(1, -1))
      : /^https?:\/\//.test(p) ? h('a', { href: p, target: '_blank', rel: 'noopener' }, p) : p));
const cells = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
const LIST = /^\s*([-*]|\d+[.)])\s+/;

export function md(text) {
  const out = []; const lines = String(text || '').split('\n'); let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    const head = /^(#{1,4})\s+(.*)$/.exec(l);
    if (head) { out.push(h(head[1].length <= 2 ? 'h3' : 'h4', { style: 'margin:14px 0 4px' }, inline(head[2]))); i++; continue; }
    if (l.trim().startsWith('|') && /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1] || '')) {
      const rows = []; const header = cells(l); i += 2;
      while (i < lines.length && lines[i].trim().startsWith('|')) rows.push(cells(lines[i++]));
      out.push(h('div', { class: 'scroll' }, h('table', null, h('tbody', null, h('tr', null, header.map((c) => h('th', null, inline(c)))), rows.map((r) => h('tr', null, r.map((c) => h('td', null, inline(c)))))))));
      continue;
    }
    if (LIST.test(l)) {
      const ordered = /^\s*\d/.test(l); const items = [];
      while (i < lines.length) {
        const m = /^(\s*)([-*]|\d+[.)])\s+(.*)$/.exec(lines[i]);
        if (m) { items.push({ indent: Math.min(m[1].length, 8), parts: inline(m[3]) }); i++; }
        else if (lines[i].trim() && /^\s{2,}/.test(lines[i]) && items.length) { items[items.length - 1].parts.push(' ', ...inline(lines[i].trim())); i++; }
        else break;
      }
      out.push(h(ordered ? 'ol' : 'ul', { style: 'margin:4px 0 8px;padding-left:22px' }, items.map((x) => h('li', { style: `margin-left:${x.indent * 8}px` }, x.parts))));
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,4})\s/.test(lines[i]) && !LIST.test(lines[i]) && !lines[i].trim().startsWith('|')) para.push(lines[i++].trim());
    out.push(h('p', { style: 'margin:0 0 8px' }, inline(para.join(' '))));
  }
  return h('div', { class: 'md', style: 'margin-top:10px' }, out);
}
