import { createOpencodeClient } from '@opencode-ai/sdk/v2/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { toolCaller } from '../helpers.js';

/** Covers what the integration tests cannot: odd timing, large results, and failures. */
type Routes = Record<string, unknown>;

const SESSION = {
  id: 'ses_1',
  title: 'Task',
  directory: '/work',
  agent: 'plan',
  model: { id: 'large/v2', providerID: 'acme', variant: 'high' },
  time: { created: 0, updated: 0 },
};
const user = (id: string, fields: object = {}) => ({
  info: { id, role: 'user', time: { created: 0 }, ...fields },
  parts: [],
});
const assistant = (id: string, fields: object = {}) => ({
  info: { id, role: 'assistant', time: { created: 0 }, ...fields },
  parts: [{ type: 'text', text: `Reply ${id}` }],
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Answers each `METHOD /path` with a value, or with what a function returns for it. */
function stub(routes: Routes) {
  const requests: { route: string; query: Record<string, string>; body: unknown }[] = [];
  const all: Routes = { 'GET /session/ses_1': SESSION, 'GET /session/status': {}, ...routes };
  const fetch = async (request: Request) => {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;
    const text = await request.text();
    requests.push({ route, query: Object.fromEntries(url.searchParams), body: text && JSON.parse(text) });
    const answer = all[route];
    const value = typeof answer === 'function' ? await answer(request) : answer;
    if (value instanceof Response) return value;
    return value === undefined ? new Response(null, { status: 404 }) : Response.json(value);
  };
  const client = createOpencodeClient({ baseUrl: 'http://stub', fetch: fetch as typeof globalThis.fetch });
  return { ...toolCaller({ client }), requests };
}

describe('the state of a session', () => {
  it('looks again when a prompt has only just arrived', async () => {
    let calls = 0;
    const { ok } = stub({
      'GET /session/status': () => (calls++ === 0 ? {} : { ses_1: { type: 'busy' } }),
      'GET /session/ses_1/message': [user('msg_1')],
      'GET /session/ses_1/todo': [{ content: 'Write tests', status: 'pending', priority: 'high' }],
      'GET /permission': [],
      'GET /question': [],
    });
    expect(await ok('opencode_session_get', { sessionID: 'ses_1' })).toMatchObject({
      state: 'working',
      todos: [{ content: 'Write tests', status: 'pending' }],
    });
  });

  it.each([
    [[], { state: 'new' }],
    [[user('msg_1')], { state: 'stopped', note: expect.stringMatching(/not answered/) }],
    [[assistant('msg_2', { finish: 'tool-calls' })], { state: 'stopped' }],
    [[assistant('msg_2')], { state: 'stopped' }],
    [
      [assistant('msg_2', { finish: 'length' })],
      { state: 'finished', note: expect.stringMatching(/length/) },
    ],
    [
      [assistant('msg_2', { error: { name: 'MessageOutputLengthError', data: {} } })],
      { state: 'failed', error: 'MessageOutputLengthError' },
    ],
  ])('of %j', async (messages, state) => {
    const { ok } = stub({ 'GET /session/ses_1/message': messages, 'GET /session/ses_1/todo': [] });
    expect(await ok('opencode_session_get', { sessionID: 'ses_1' })).toMatchObject(state);
  });

  it('ignores requests of other sessions and of aborted subagents', async () => {
    const permission = (id: string, sessionID: string) => ({
      id,
      sessionID,
      permission: 'bash',
      patterns: [],
    });
    const { ok } = stub({
      'GET /session/status': {
        ses_1: { type: 'busy' },
        ses_child: { type: 'busy' },
        ses_other: { type: 'busy' },
      },
      'GET /session/ses_child': { ...SESSION, id: 'ses_child', parentID: 'ses_1' },
      'GET /session/ses_other': { ...SESSION, id: 'ses_other' },
      'GET /session/ses_1/message': [user('msg_1')],
      'GET /session/ses_1/todo': [],
      'GET /permission': [
        permission('per_child', 'ses_child'),
        permission('per_other', 'ses_other'),
        permission('per_aborted', 'ses_aborted'),
      ],
      'GET /question': [],
    });
    const { state, permissions } = await ok('opencode_session_get', { sessionID: 'ses_1' });
    expect(state).toBe('needs_input');
    expect(permissions.map(({ permissionID }: { permissionID: string }) => permissionID)).toEqual([
      'per_child',
    ]);
  });
});

describe('opencode_session_prompt', () => {
  const answered = (route = 'POST /session/ses_1/prompt_async') => {
    let sent = false;
    return {
      [route]: () => {
        sent = true;
        return new Response(null, { status: 204 });
      },
      'GET /session/ses_1/message': () => (sent ? [user('msg_1'), assistant('msg_2')] : []),
    };
  };

  it('keeps the agent, model and variant of the session', async () => {
    const { ok, requests } = stub(answered());
    await ok('opencode_session_prompt', { sessionID: 'ses_1', prompt: 'Go on' });
    expect(requests.find(({ route }) => route.startsWith('POST'))?.body).toEqual({
      agent: 'plan',
      model: { providerID: 'acme', modelID: 'large/v2' },
      variant: 'high',
      parts: [{ type: 'text', text: 'Go on' }],
    });
  });

  it('lets another agent use its own model', async () => {
    const { ok, requests } = stub({ ...answered(), 'GET /agent': [{ name: 'build', mode: 'primary' }] });
    await ok('opencode_session_prompt', { sessionID: 'ses_1', prompt: 'Go on', agent: 'build' });
    expect(requests.find(({ route }) => route.startsWith('POST'))?.body).toEqual({
      agent: 'build',
      parts: [{ type: 'text', text: 'Go on' }],
    });
  });

  it('notices when nothing happens', async () => {
    const { fail } = stub({
      'POST /session/ses_1/prompt_async': () => {
        const start = Date.now();
        let elapsed = 0;
        vi.spyOn(Date, 'now').mockImplementation(() => {
          elapsed += 5_000;
          return start + elapsed;
        });
        return new Response(null, { status: 204 });
      },
      'GET /session/ses_1/message': [user('msg_1'), assistant('msg_2')],
    });
    const error = await fail('opencode_session_prompt', { sessionID: 'ses_1', prompt: 'Go on' });
    expect(error.reason).toBe('NotStarted');
  });

  it('reports a slash command that fails right away', async () => {
    const { fail } = stub({
      'GET /command': [{ name: 'review', hints: [] }],
      'POST /session/ses_1/command': () =>
        Response.json({ name: 'BadRequest', data: { message: 'Broken template' } }, { status: 400 }),
      'GET /session/ses_1/message': [],
    });
    const input = { sessionID: 'ses_1', prompt: '', command: 'review' };
    expect(await fail('opencode_session_prompt', input)).toEqual({
      code: 400,
      reason: 'BadRequest',
      message: 'Broken template',
    });
  });
});

describe('large results', () => {
  it('leaves out patches that do not fit, unless asked for one file', async () => {
    const change = (file: string, length: number) => ({
      file,
      patch: 'x'.repeat(length),
      additions: 1,
      deletions: 0,
      status: 'modified',
    });
    const diffs = [change('a', 30_000), change('b', 60_000), change('c', 10_000)];
    const { ok } = stub({ 'GET /session/ses_1/message': [user('msg_1', { summary: { diffs } })] });
    const all = await ok('opencode_session_diff', { sessionID: 'ses_1' });
    expect(all.prompts[0].files).toMatchObject([
      { file: 'a', patch: expect.any(String) },
      { file: 'b', patchOmitted: true },
      { file: 'c', patch: expect.any(String) },
    ]);
    const one = await ok('opencode_session_diff', { sessionID: 'ses_1', file: 'b' });
    expect(one.prompts[0].files[0].patch).toMatch(/^x{50000}… \(10000 more characters\)$/);
  });

  it('shortens what a tool was given', async () => {
    const state = { status: 'completed', input: { content: 'x'.repeat(2_000) }, output: 'ok' };
    const message = { ...assistant('msg_2'), parts: [{ type: 'tool', tool: 'write', state }] };
    const { ok } = stub({ 'GET /session/ses_1/message': [message] });
    const { messages } = await ok('opencode_session_messages', { sessionID: 'ses_1' });
    expect(messages[0].tools).toEqual([
      {
        tool: 'write',
        status: 'completed',
        input: { content: `${'x'.repeat(500)}… (1500 more characters)` },
      },
    ]);
  });
});

describe('failures', () => {
  it('reports a server that cannot be reached', async () => {
    const { fail } = stub({
      'GET /project': () => {
        throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') });
      },
    });
    const error = await fail('opencode_project_list');
    expect(error).toEqual({ reason: 'ClientError', message: 'fetch failed: connect ECONNREFUSED' });
  });

  it('reports a server that is not opencode', async () => {
    const page = new Response('<html></html>', { headers: { 'content-type': 'text/html' } });
    const { fail } = stub({ 'GET /project': page });
    expect((await fail('opencode_project_list')).message).toMatch(/not supported by this version/);
  });

  it('stops waiting when the agent run is cancelled', async () => {
    const { call } = stub({
      'GET /session/status': { ses_1: { type: 'busy' } },
      'GET /permission': [],
      'GET /question': [],
    });
    const run = new AbortController();
    const waiting = call('opencode_session_wait', { sessionIDs: ['ses_1'] }, run.signal);
    setTimeout(() => run.abort(new Error('cancelled')), 50);
    await expect(waiting).rejects.toThrow('cancelled');
  });
});
