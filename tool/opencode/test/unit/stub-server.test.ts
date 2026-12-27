import { OpenCode } from '@opencode/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { toolCaller } from '../helpers.js';

/** Covers what the integration tests cannot: odd timing, large results, and failures. */
type Routes = Record<string, unknown>;

const SESSION = {
  id: 'ses_1',
  title: 'Task',
  location: { directory: '/work' },
  agent: 'plan',
  cost: 0,
  tokens: { input: 0, output: 0 },
  time: { created: 0, updated: 0 },
};
const MODEL = { id: 'large/v2', providerID: 'acme' };
const user = (id: string) => ({ id, type: 'user', time: { created: 0 }, text: 'Do it' });
const idle = (outcome: string, fields: object = {}) => ({
  id: 'msg_9',
  type: 'idle',
  outcome,
  time: { created: 0 },
  ...fields,
});
const assistant = (id: string, fields: object = {}) => ({
  id,
  type: 'assistant',
  agent: 'plan',
  model: MODEL,
  time: { created: 0 },
  content: [{ type: 'text', text: `Reply ${id}` }],
  ...fields,
});
const DONE = [idle('succeeded'), assistant('msg_2', { finish: 'stop' }), user('msg_1')];

/** The newest message first, as the tools ask for them. */
const messages = (list: { type: string }[] | (() => { type: string }[])) => (request: Request) => {
  const type = new URL(request.url).searchParams.get('type');
  const all = typeof list === 'function' ? list() : list;
  return { data: all.filter((message) => !type || message.type === type), cursor: {} };
};

afterEach(() => {
  vi.restoreAllMocks();
});

/** Answers each `METHOD /path` with a value, or with what a function returns for it. */
function stub(routes: Routes) {
  const requests: { route: string; body: unknown }[] = [];
  const location = { directory: '/work', project: { id: 'project', directory: '/work', canonical: '/work' } };
  const all: Routes = {
    'GET /session/ses_1': { data: SESSION },
    'GET /session/active': { data: {} },
    'GET /session': { data: [], cursor: {} },
    'GET /session/ses_1/inbox': { data: [] },
    'GET /session/ses_1/message': messages(DONE),
    'GET /permission/request': { location, data: [] },
    'GET /form': { location, data: [] },
    'GET /plugin': { location, data: [{ id: 'builtin' }] },
    ...routes,
  };
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const route = `${request.method} ${new URL(request.url).pathname.replace(/^\/api/, '')}`;
    const text = await request.clone().text();
    requests.push({ route, body: text && JSON.parse(text) });
    const answer = all[route];
    const value = typeof answer === 'function' ? await answer(request) : answer;
    if (value instanceof Response) return value;
    if (value !== undefined) return Response.json(value);
    throw new Error(`The stub has nothing for ${route}`);
  };
  const client = OpenCode.make({ baseUrl: 'http://stub', fetch: fetch as typeof globalThis.fetch });
  const posts = () => requests.filter(({ route }) => route.startsWith('POST'));
  return { ...toolCaller({ client }), posts };
}

const RUNNING = { type: 'running' };
const empty = () => new Response(null, { status: 204 });

describe('the state of a session', () => {
  it('looks again when a prompt has only just arrived', async () => {
    let calls = 0;
    const { ok } = stub({
      'GET /session/active': () => ({ data: calls++ === 0 ? {} : { ses_1: RUNNING } }),
      'GET /session/ses_1/message': messages([user('msg_1')]),
    });
    expect(await ok('opencode_session_get', { sessionID: 'ses_1' })).toMatchObject({ state: 'working' });
  });

  it('looks again when a subagent is about to report back', async () => {
    let calls = 0;
    const { ok } = stub({
      'GET /session/active': () => ({ data: calls++ === 0 ? {} : { ses_1: RUNNING } }),
      'GET /session': { data: [{ ...SESSION, id: 'ses_child', parentID: 'ses_1' }], cursor: {} },
    });
    expect(await ok('opencode_session_get', { sessionID: 'ses_1' })).toMatchObject({ state: 'working' });
  });

  it('is working for as long as a subagent is', async () => {
    const { ok } = stub({
      'GET /session/active': { data: { ses_grandchild: RUNNING } },
      'GET /session/ses_grandchild': { data: { ...SESSION, id: 'ses_grandchild', parentID: 'ses_child' } },
      'GET /session/ses_child': { data: { ...SESSION, id: 'ses_child', parentID: 'ses_1' } },
    });
    expect(await ok('opencode_session_get', { sessionID: 'ses_1' })).toMatchObject({ state: 'working' });
  });

  it.each([
    [[], { state: 'new' }],
    [[{ id: 'msg_0', type: 'agent-switched', time: { created: 0 } }], { state: 'new' }],
    [[user('msg_1')], { state: 'stopped', note: expect.stringMatching(/restarted/) }],
    [[assistant('msg_2', { finish: 'tool-calls' })], { state: 'stopped' }],
    [[idle('interrupted'), assistant('msg_2')], { state: 'stopped', note: 'It was aborted.' }],
    [DONE, { state: 'finished', lastReply: 'Reply msg_2', model: 'acme/large/v2' }],
    [
      [idle('succeeded'), assistant('msg_2', { finish: 'length' })],
      { state: 'finished', note: expect.stringMatching(/length/) },
    ],
    [
      [idle('failed', { error: { type: 'provider.auth', message: '' } })],
      { state: 'failed', error: 'provider.auth' },
    ],
  ])('of %j', async (list, state) => {
    const { ok } = stub({ 'GET /session/ses_1/message': messages(list) });
    expect(await ok('opencode_session_get', { sessionID: 'ses_1' })).toMatchObject(state);
  });

  it('ignores requests of other sessions', async () => {
    const permission = (id: string, sessionID: string) => ({ id, sessionID, action: 'shell', resources: [] });
    const { ok } = stub({
      'GET /session/active': { data: { ses_1: RUNNING, ses_child: RUNNING, ses_other: RUNNING } },
      'GET /session/ses_child': { data: { ...SESSION, id: 'ses_child', parentID: 'ses_1' } },
      'GET /session/ses_other': { data: { ...SESSION, id: 'ses_other' } },
      'GET /permission/request': {
        data: [permission('per_child', 'ses_child'), permission('per_other', 'ses_other')],
      },
    });
    const { state, permissions } = await ok('opencode_session_get', { sessionID: 'ses_1' });
    expect(state).toBe('needs_input');
    expect(permissions).toEqual([
      { permissionID: 'per_child', sessionID: 'ses_child', permission: 'shell', patterns: [] },
    ]);
  });
});

describe('opencode_session_prompt', () => {
  const answered = () => {
    let sent = false;
    return {
      'POST /session/ses_1/prompt': () => {
        sent = true;
        return { data: { id: 'msg_3' } };
      },
      'POST /session/ses_1/agent': empty,
      'POST /session/ses_1/model': empty,
      'GET /session/ses_1/message': messages(() => (sent ? [user('msg_3'), ...DONE] : DONE)),
    };
  };

  it('keeps the agent and model of the session', async () => {
    const { ok, posts } = stub(answered());
    await ok('opencode_session_prompt', { sessionID: 'ses_1', prompt: 'Go on' });
    expect(posts()).toEqual([{ route: 'POST /session/ses_1/prompt', body: { text: 'Go on' } }]);
  });

  it('switches to another agent and model first', async () => {
    const { ok, posts } = stub({
      ...answered(),
      'GET /agent': { data: [{ id: 'build', mode: 'primary' }] },
      'GET /model': { data: [MODEL] },
    });
    const input = { sessionID: 'ses_1', prompt: 'Go on', agent: 'build', model: 'acme/large/v2' };
    await ok('opencode_session_prompt', input);
    expect(posts()).toEqual([
      { route: 'POST /session/ses_1/agent', body: { agent: 'build' } },
      { route: 'POST /session/ses_1/model', body: { model: MODEL } },
      { route: 'POST /session/ses_1/prompt', body: { text: 'Go on' } },
    ]);
  });

  it('notices when nothing happens', async () => {
    const { fail } = stub({
      'POST /session/ses_1/prompt': () => {
        const start = Date.now();
        let elapsed = 0;
        vi.spyOn(Date, 'now').mockImplementation(() => {
          elapsed += 5_000;
          return start + elapsed;
        });
        return { data: { id: 'msg_3' } };
      },
    });
    const error = await fail('opencode_session_prompt', { sessionID: 'ses_1', prompt: 'Go on' });
    expect(error.reason).toBe('NotStarted');
  });
});

describe('opencode_question_answer', () => {
  it('gives each field the kind of value it needs', async () => {
    const fields = [
      { key: 'q0', type: 'string', title: 'Name' },
      { key: 'q1', type: 'multiselect', options: [] },
      { key: 'link', type: 'external', url: 'https://example.com' },
      { key: 'q2', type: 'integer' },
      { key: 'q3', type: 'boolean' },
    ];
    const { ok, posts, fail } = stub({
      'GET /session/ses_1/form': { data: [{ id: 'frm_1', sessionID: 'ses_1', fields }] },
      'POST /session/ses_1/form/frm_1/reply': empty,
    });
    const input = { sessionID: 'ses_1', questionID: 'frm_1' };
    await ok('opencode_question_answer', { ...input, answers: [['Bob'], ['a', 'b'], ['3'], ['true']] });
    expect(posts()[0]?.body).toEqual({ answer: { q0: 'Bob', q1: ['a', 'b'], q2: 3, q3: true } });
    const wrong = { ...input, answers: [['Bob'], ['a'], ['many'], ['true']] };
    expect((await fail('opencode_question_answer', wrong)).message).toBe('"many" is not a number');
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
    const { ok } = stub({ 'GET /session/ses_1/diff': { data: diffs } });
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
    const state = { status: 'completed', input: { content: 'x'.repeat(2_000) }, content: [] };
    const message = assistant('msg_2', { content: [{ type: 'tool', name: 'write', state }] });
    const { ok } = stub({ 'GET /session/ses_1/message': messages([message]) });
    const result = await ok('opencode_session_messages', { sessionID: 'ses_1' });
    expect(result.messages[0].tools).toEqual([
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
    expect(await fail('opencode_project_list')).toEqual({
      reason: 'Unavailable',
      message: 'The opencode server did not answer: connect ECONNREFUSED',
    });
  });

  it('reports a proxy whose server is away', async () => {
    const { fail } = stub({ 'GET /project': new Response('Bad Gateway', { status: 502 }) });
    expect(await fail('opencode_project_list')).toMatchObject({ code: 502, reason: 'Unavailable' });
  });

  it('reports a server that is not opencode 2', async () => {
    const page = new Response('<html></html>', { headers: { 'content-type': 'text/html' } });
    const { fail } = stub({ 'GET /project': page });
    expect((await fail('opencode_project_list')).message).toMatch(
      /not look like one of an opencode 2 server/,
    );
  });

  it('stops waiting when the agent run is cancelled', async () => {
    const { call } = stub({ 'GET /session/active': { data: { ses_1: RUNNING } } });
    const run = new AbortController();
    const waiting = call('opencode_session_wait', { sessionIDs: ['ses_1'] }, run.signal);
    setTimeout(() => run.abort(new Error('cancelled')), 50);
    await expect(waiting).rejects.toThrow('cancelled');
  });
});
