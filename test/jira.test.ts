import { describe, expect, it } from 'vitest';
import { JiraTracker, adfToText } from '../src/jira.js';

const doc = (...paras: string[]) => ({ type: 'doc', version: 1, content: paras.map((p) => ({ type: 'paragraph', content: [{ type: 'text', text: p }] })) });

/** A scripted Jira: answers by method and path, keeps what it was asked. */
function fakeJira(routes: Record<string, (body: any, english: boolean) => { status?: number; json?: unknown }>) {
  const calls: { method: string; path: string; body: any; auth: string }[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname + new URL(url).search; const body = init.body instanceof FormData ? init.body : init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init.method ?? 'GET', path, body, auth: String((init.headers as Record<string, string>).authorization) });
    const route = routes[`${init.method ?? 'GET'} ${new URL(url).pathname}`];
    const r = route ? route(body, (init.headers as Record<string, string>)['x-force-accept-language'] === 'true') : { status: 404 };
    return new Response(r.json === undefined ? null : JSON.stringify(r.json), { status: r.status ?? 200 });
  }) as unknown as typeof fetch;
  return { tracker: new JiraTracker({ baseUrl: 'https://jira.example.test/', email: 'me@example.test', token: 'secret' }, fetchFn), calls };
}

describe('the Jira tracker', () => {
  it('reads an issue as plain text and tells a missing one from an error', async () => {
    const { tracker, calls } = fakeJira({
      'GET /rest/api/3/issue/APP-1': () => ({ json: { key: 'APP-1', fields: { summary: 'Попап поверх Guide', description: doc('Шаги:', 'открыть по пушу'), status: { name: 'Ready for Testing' }, project: { key: 'APP' }, created: '2026-11-26', updated: '2026-11-27', comment: { comments: [{ created: '2026-11-27', author: { displayName: 'Анна' }, body: doc('Не воспроизводится') }] } }, changelog: { histories: [{ created: '2026-11-27T10:00', author: { displayName: 'Анна' }, items: [{ field: 'status', fromString: 'В работе', toString: 'Ready for Testing' }, { field: 'assignee', fromString: 'A', toString: 'B' }] }, { created: '2026-11-26T09:00', author: { displayName: 'Владелец' }, items: [{ field: 'status', fromString: 'К выполнению', toString: 'В работе' }] }] } } }),
    });
    const i = (await tracker.get('APP-1'))!;
    expect(i).toMatchObject({ key: 'APP-1', project: 'APP', title: 'Попап поверх Guide', status: 'Ready for Testing', description: 'Шаги:\nоткрыть по пушу' });
    expect(i.comments).toEqual([{ at: '2026-11-27', author: 'Анна', text: 'Не воспроизводится' }]);
    expect(i.statusHistory).toEqual([{ at: '2026-11-26T09:00', author: 'Владелец', from: 'К выполнению', to: 'В работе' }, { at: '2026-11-27T10:00', author: 'Анна', from: 'В работе', to: 'Ready for Testing' }]);
    expect(calls[0]!.auth).toBe(`Basic ${Buffer.from('me@example.test:secret').toString('base64')}`);
    expect(await tracker.get('APP-404')).toBeNull();
    await expect(tracker.get('../../admin')).rejects.toThrow('не похоже на ключ');
  });

  it('searches by JQL for a watcher, closed issues too, with the number of comments', async () => {
    const { tracker, calls } = fakeJira({ 'POST /rest/api/3/search/jql': () => ({ json: { issues: [{ key: 'APP-2', fields: { summary: 'Баг', status: { name: 'Done' }, updated: '2026-12-01T10:00:00.000+0000', comment: { total: 3, comments: [] } } }, { key: 'APP-3', fields: { summary: 'Ещё', status: { name: 'Open' } } }] } }) });
    expect(await tracker.search('project = APP ORDER BY updated DESC')).toEqual([
      { key: 'APP-2', title: 'Баг', status: 'Done', updatedAt: '2026-12-01T10:00:00.000+0000', comments: 3 },
      { key: 'APP-3', title: 'Ещё', status: 'Open', updatedAt: '', comments: 0 },
    ]);
    expect(calls[0]!.body).toEqual({ jql: 'project = APP ORDER BY updated DESC', maxResults: 100, fields: ['summary', 'status', 'updated', 'comment'] });
    await expect(tracker.search(' ')).rejects.toThrow('пустой');
  });

  it('reads every page of a search and refuses a query bigger than the limit instead of cutting it', async () => {
    const page = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ key: `APP-${from + i}`, fields: { summary: 'x', status: { name: 'Open' } } }));
    const { tracker, calls } = fakeJira({ 'POST /rest/api/3/search/jql': (body) => ({ json: body.nextPageToken ? { issues: page(100, 20), isLast: true } : { issues: page(0, 100), nextPageToken: 'p2', isLast: false } }) });
    expect((await tracker.search('project = APP')).length).toBe(120);
    expect(calls.map((c) => c.body.nextPageToken)).toEqual([undefined, 'p2']);
    await expect(tracker.search('project = APP', 110)).rejects.toThrow('больше 110 задач');
  });

  it('lists the open issues of a project key or of a JQL scope', async () => {
    const { tracker, calls } = fakeJira({ 'POST /rest/api/3/search/jql': () => ({ json: { issues: [{ key: 'APP-2', fields: { summary: 'Баг', status: { name: 'В работе' } } }] } }) });
    expect((await tracker.list('APP')).map((i) => [i.key, i.title, i.status, i.project])).toEqual([['APP-2', 'Баг', 'В работе', 'APP']]);
    expect(calls[0]!.body.jql).toBe('project = APP AND statusCategory != Done ORDER BY updated DESC');
    await tracker.list('project = APP AND component = Parent');
    expect(calls[1]!.body.jql).toBe('(project = APP AND component = Parent) AND statusCategory != Done ORDER BY updated DESC');
    await expect(tracker.list('')).rejects.toThrow('не задана область');
  });

  it('moves an issue by the name of the target status and adds a comment', async () => {
    const issue = { key: 'APP-3', fields: { summary: 'Задача', status: { name: 'В работе' } } };
    const { tracker, calls } = fakeJira({
      'GET /rest/api/3/issue/APP-3': () => ({ json: issue }),
      'GET /rest/api/3/issue/APP-3/transitions': () => ({ json: { transitions: [{ id: '11', name: 'Review', to: { name: 'Проверка' } }, { id: '12', name: 'Ready for Testing', to: { name: 'Ready for Testing' } }] } }),
      'POST /rest/api/3/issue/APP-3/transitions': () => ({ status: 204 }),
      'POST /rest/api/3/issue/APP-3/comment': () => ({ status: 201, json: {} }),
    });
    await tracker.update('APP-3', { status: 'проверка', comment: '[Майя · ПМ] Передано\nна проверку' });
    expect(calls.find((c) => c.method === 'POST' && c.path.endsWith('/transitions'))!.body).toEqual({ transition: { id: '11' } });
    expect(adfToText(calls.find((c) => c.path.endsWith('/comment'))!.body.body).trim()).toBe('[Майя · ПМ] Передано\nна проверку');
    await expect(tracker.update('APP-3', { status: 'Нет такого' })).rejects.toThrow('Доступны: Проверка, Ready for Testing');
  });

  it('attaches a file to an issue', async () => {
    const issue = { key: 'APP-4', fields: { summary: 'Задача', status: { name: 'To Do' } } };
    const { tracker, calls } = fakeJira({ 'GET /rest/api/3/issue/APP-4': () => ({ json: issue }), 'POST /rest/api/3/issue/APP-4/attachments': () => ({ json: [{ id: '1' }] }) });
    const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'aya-jira-')), 'research.md'); fs.writeFileSync(file, '# Research');
    await tracker.update('APP-4', { attachment: file });
    const sent = calls.find((c) => c.path.endsWith('/attachments'))!.body as FormData;
    const f = sent.get('file') as File;
    expect(f.name).toBe('research.md'); expect(await f.text()).toBe('# Research');
  });

  it('finds a status by its English name when Jira answers in another language', async () => {
    const { tracker, calls } = fakeJira({
      'GET /rest/api/3/issue/APP-4': () => ({ json: { key: 'APP-4', fields: { summary: 'Задача', status: { name: 'К выполнению' } } } }),
      'GET /rest/api/3/issue/APP-4/transitions': (_b, english) => ({ json: { transitions: [{ id: '21', name: english ? 'In Progress' : 'В работе', to: { name: english ? 'In Progress' : 'В работе' } }] } }),
      'POST /rest/api/3/issue/APP-4/transitions': () => ({ status: 204 }),
    });
    await tracker.update('APP-4', { status: 'In Progress' });
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ transition: { id: '21' } });
    await expect(tracker.update('APP-4', { status: 'Нет такого' })).rejects.toThrow('Доступны: В работе');
  });

  it('finds the end of an issue\'s active sprint through the sprint field, asked for once', async () => {
    const fields = { json: [{ id: 'summary', schema: { type: 'string' } }, { id: 'customfield_10020', schema: { type: 'array', custom: 'com.pyxis.greenhopper.jira:gh-sprint' } }] };
    const { tracker, calls } = fakeJira({
      'GET /rest/api/3/field': () => fields,
      'GET /rest/api/3/issue/DEMO-1': () => ({ json: { key: 'DEMO-1', fields: { customfield_10020: [
        { id: 1, state: 'closed', endDate: '2026-12-01T10:00:00.000Z' },
        { id: 3, state: 'active', endDate: '2027-01-09T10:00:00.000Z' },
        { id: 2, state: 'active', endDate: '2027-01-05T10:00:00.000Z' },
        { id: 4, state: 'future', endDate: '2027-01-02T10:00:00.000Z' },
      ] } } }),
      'GET /rest/api/3/issue/DEMO-2': () => ({ json: { key: 'DEMO-2', fields: { customfield_10020: [{ id: 1, state: 'closed', endDate: '2026-12-01T10:00:00.000Z' }] } } }),
      'GET /rest/api/3/issue/DEMO-3': () => ({ json: { key: 'DEMO-3', fields: { customfield_10020: null } } }),
    });
    // the earliest end among the active sprints; closed and future ones do not count
    expect(await tracker.activeSprintEnd('DEMO-1')).toBe('2027-01-05T10:00:00.000Z');
    expect(await tracker.activeSprintEnd('DEMO-2')).toBeNull();
    expect(await tracker.activeSprintEnd('DEMO-3')).toBeNull();
    expect(await tracker.activeSprintEnd('DEMO-404')).toBeNull();
    expect(calls.filter((c) => c.path === '/rest/api/3/field')).toHaveLength(1);
    expect(calls.find((c) => c.path.startsWith('/rest/api/3/issue/DEMO-1'))!.path).toBe('/rest/api/3/issue/DEMO-1?fields=customfield_10020');
    expect(await tracker.activeSprintEnd('../x')).toBeNull();
  });

  it('a Jira without a sprint field has no sprint: the issue is not asked for, and an error of the field list is not kept', async () => {
    let fail = true;
    const { tracker, calls } = fakeJira({
      'GET /rest/api/3/field': () => (fail ? { status: 500, json: { errorMessages: ['boom'] } } : { json: [{ id: 'summary', schema: { type: 'string' } }] }),
      'GET /rest/api/3/issue/DEMO-1': () => ({ json: { key: 'DEMO-1', fields: {} } }),
    });
    await expect(tracker.activeSprintEnd('DEMO-1')).rejects.toThrow('500');
    fail = false;
    expect(await tracker.activeSprintEnd('DEMO-1')).toBeNull();
    expect(await tracker.activeSprintEnd('DEMO-1')).toBeNull();
    expect(calls.filter((c) => c.path === '/rest/api/3/field')).toHaveLength(2);
    expect(calls.filter((c) => c.path.startsWith('/rest/api/3/issue/'))).toHaveLength(0);
  });
});
