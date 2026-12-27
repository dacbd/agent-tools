import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeAll, describe, expect, inject, it } from 'vitest';
import { connect, toolCaller } from '../helpers.js';
import { script } from './model.js';
import { setupProject } from './project.js';

let project: Awaited<ReturnType<typeof setupProject>>;
beforeAll(async () => {
  project = await setupProject('sessions');
  const commands = join(project.directory, '.opencode/command');
  await mkdir(commands, { recursive: true });
  const template = script({ tool: 'shell', command: 'sleep 1; echo $ARGUMENTS > said.txt' });
  await writeFile(join(commands, 'say.md'), `---\ndescription: Say something\n---\n${template}\n"Said it"\n`);
});

describe('starting and following a session', () => {
  it('works on a task and reports the result', async () => {
    const { directory, ok, start, wait } = project;
    const filePath = join(directory, 'hello.txt');
    const id = await start([{ tool: 'write', path: filePath, content: 'hello\n' }, 'Wrote the file'], {
      title: 'Say hello',
    });
    expect(await wait(id)).toMatchObject({
      sessionID: id,
      title: 'Say hello',
      directory,
      agent: 'build',
      model: 'scripted/scripted',
      state: 'finished',
      lastReply: 'Wrote the file',
      tokens: { input: 20, output: 10 },
    });
    expect(await readFile(filePath, 'utf8')).toBe('hello\n');

    const { messages } = await ok('opencode_session_messages', { sessionID: id });
    expect(messages.map(({ role }: { role: string }) => role)).toEqual(['user', 'assistant', 'assistant']);
    expect(messages[1].tools).toEqual([
      { tool: 'write', status: 'completed', input: { path: filePath, content: 'hello\n' } },
    ]);
    expect(messages[2].text).toBe('Wrote the file');

    const { prompts } = await ok('opencode_session_diff', { sessionID: id });
    expect(prompts).toEqual([
      {
        messageID: messages[0].messageID,
        files: [
          {
            file: 'hello.txt',
            status: 'added',
            additions: 1,
            deletions: 0,
            patch: expect.stringContaining('+hello'),
          },
        ],
      },
    ]);
    expect(await ok('opencode_session_diff', { sessionID: id, file: 'other.txt' })).toEqual({ prompts: [] });
  });

  it('pages through messages and shows tool output on request', async () => {
    const { ok, start, wait } = project;
    const id = await start([{ tool: 'shell', command: 'echo output' }, 'Done']);
    await wait(id);
    const last = await ok('opencode_session_messages', { sessionID: id, limit: 1 });
    expect(last.messages).toMatchObject([{ role: 'assistant', text: 'Done' }]);
    const input = { sessionID: id, limit: 1, before: last.before, includeToolOutput: true };
    const previous = await ok('opencode_session_messages', input);
    expect(previous.messages).toMatchObject([{ tools: [{ tool: 'shell', output: 'output\n' }] }]);
  });

  it('keeps the conversation and the agent in the next prompt', async () => {
    const { ok, start, wait } = project;
    const id = await start(['A plan'], { agent: 'plan' });
    expect(await wait(id)).toMatchObject({ agent: 'plan', lastReply: 'A plan' });
    await ok('opencode_session_prompt', { sessionID: id, prompt: script('A better plan') });
    expect(await wait(id)).toMatchObject({ agent: 'plan', lastReply: 'A better plan' });
    await ok('opencode_session_prompt', { sessionID: id, prompt: script('Built'), agent: 'build' });
    expect(await wait(id)).toMatchObject({ agent: 'build', lastReply: 'Built' });
  });

  it('takes another prompt while it is working', async () => {
    const { ok, start, wait } = project;
    const id = await start([{ tool: 'shell', command: 'sleep 2' }, 'First']);
    const result = await ok('opencode_session_prompt', { sessionID: id, prompt: script('Second') });
    expect(result).toEqual({ sessionID: id, state: 'working', queued: true });
    expect(await wait(id)).toMatchObject({ state: 'finished', lastReply: 'Second' });
  });

  it('runs a slash command with arguments', async () => {
    const { directory, ok, wait } = project;
    const input = { directory, command: 'say', prompt: 'good morning' };
    const { sessionID, state } = await ok('opencode_session_start', input);
    expect(state).toBe('working');
    expect(await wait(sessionID)).toMatchObject({ state: 'finished', lastReply: 'Said it' });
    expect(await readFile(join(directory, 'said.txt'), 'utf8')).toBe('good morning\n');
  });

  it('waits for the first of several sessions', async () => {
    const { ok, start } = project;
    const slow = await start([{ hang: true }]);
    const fast = await start(['Fast']);
    const input = { sessionIDs: [slow, fast], until: 'any' };
    const { sessions } = await ok('opencode_session_wait', input);
    expect(sessions).toMatchObject([{ state: 'working' }, { state: 'finished', lastReply: 'Fast' }]);
    const timedOut = await ok('opencode_session_wait', { ...input, until: 'all', timeoutSeconds: 1 });
    expect(timedOut).toMatchObject({
      timedOut: true,
      sessions: [{ state: 'working' }, { state: 'finished' }],
    });
    await ok('opencode_session_abort', { sessionID: slow });
  });
});

describe('sessions that do not finish', () => {
  it('aborts a session, which can continue afterwards', async () => {
    const { ok, start, wait } = project;
    const id = await start([{ hang: true }]);
    expect(await ok('opencode_session_get', { sessionID: id })).toMatchObject({ state: 'working' });
    expect(await ok('opencode_session_abort', { sessionID: id })).toMatchObject({ state: 'stopped' });
    await ok('opencode_session_prompt', { sessionID: id, prompt: script('Back again') });
    expect(await wait(id)).toMatchObject({ state: 'finished', lastReply: 'Back again' });
  });

  it('stops a subagent that works in the background, and what it reports back to', async () => {
    const { client, ok, start } = project;
    const subagent = { tool: 'subagent', agent: 'general', description: 'Wait' };
    const id = await start([{ ...subagent, prompt: script({ hang: true }) }, 'Started it']);
    const children = async () => (await client.session.list({ parentID: id })).data;
    await expect.poll(children, { timeout: 5_000 }).toHaveLength(1);
    await expect.poll(() => client.session.active(), { timeout: 5_000 }).not.toHaveProperty(id);
    expect(await ok('opencode_session_get', { sessionID: id })).toMatchObject({ state: 'working' });
    expect(await ok('opencode_session_abort', { sessionID: id })).toMatchObject({ state: 'stopped' });
    const active = await client.session.active();
    for (const child of await children()) expect(active).not.toHaveProperty(child.id);
  });

  it('reports an error of the model provider', async () => {
    const { start, wait } = project;
    const report = await wait(await start([{ fail: 'Your credit balance is too low' }]));
    expect(report).toMatchObject({ state: 'failed', error: 'Your credit balance is too low' });
  });

  it('tells when opencode keeps retrying', async () => {
    const { ok, start } = project;
    const id = await start([{ fail: 'Overloaded', status: 503 }]);
    await expect
      .poll(() => ok('opencode_session_get', { sessionID: id }))
      .toMatchObject({
        state: 'working',
        error: expect.stringMatching(/overloaded/i),
        note: expect.stringMatching(/retrying/),
      });
    expect(await ok('opencode_session_abort', { sessionID: id })).toMatchObject({ state: 'stopped' });
  });
});

describe('mistakes', () => {
  it.each([
    [{ agent: 'nobody' }, /no agent "nobody"/, /build, plan/],
    [{ agent: 'general' }, /no agent "general"/, /build, plan/],
    [{ model: 'scripted/huge' }, /no model "scripted\/huge"/, /scripted\/scripted/],
    [{ command: 'fly' }, /no command "fly"/, /say/],
    [{ prompt: ' ' }, /must not be empty/, undefined],
    [{ directory: 'sessions' }, /not an absolute path/, /project_list/],
    [{ directory: '/does/not/exist' }, /cannot open the directory/, /exist on the server/],
  ])('refuses %j before it creates a session', async (input, message, hint) => {
    const { client, directory, fail } = project;
    const count = async () => (await client.session.list({ limit: 1_000 })).data.length;
    const before = await count();
    const error = await fail('opencode_session_start', {
      directory,
      prompt: 'x',
      worktree: 'unused',
      ...input,
    });
    expect(error.message).toMatch(message);
    if (hint) expect(error.hint).toMatch(hint);
    expect(await count()).toBe(before);
    const { project: here } = await client.location.get({ location: { directory } });
    const worktrees = await client.worktree.list({ projectID: here.id });
    expect(worktrees.filter(({ strategy }) => strategy)).toEqual([]);
  });

  it('reports an unknown session', async () => {
    const error = await project.fail('opencode_session_get', { sessionID: 'ses_unknown' });
    expect(error).toEqual({ code: 404, reason: 'SessionNotFoundError', message: expect.any(String) });
  });

  it('reports a wrong password', async () => {
    const tools = toolCaller({ client: connect(inject('url'), 'wrong') });
    expect(await tools.fail('opencode_project_list')).toMatchObject({ code: 401, reason: 'Unauthorized' });
  });
});

describe('deleting and reverting', () => {
  it('stops a session before it deletes it', async () => {
    const { client, fail, ok, start } = project;
    const id = await start([{ hang: true }]);
    expect(await ok('opencode_session_delete', { sessionID: id })).toEqual({ deleted: id });
    expect(await client.session.active()).not.toHaveProperty(id);
    expect(await fail('opencode_session_get', { sessionID: id })).toMatchObject({ code: 404 });
  });

  it('undoes changes and brings them back', async () => {
    const { directory, fail, ok, start, wait } = project;
    const filePath = join(directory, 'temporary.txt');
    const sessionID = await start([{ tool: 'write', path: filePath, content: 'text\n' }, 'Written']);
    await wait(sessionID);
    const { prompts } = await ok('opencode_session_diff', { sessionID });
    const { messageID } = prompts[0];

    const { files } = await ok('opencode_session_revert', { sessionID, messageID });
    expect(files).toMatchObject([{ file: 'temporary.txt' }]);
    expect(existsSync(filePath)).toBe(false);
    expect(await ok('opencode_session_unrevert', { sessionID })).toEqual({ restored: messageID });
    expect(await readFile(filePath, 'utf8')).toBe('text\n');

    expect((await fail('opencode_session_unrevert', { sessionID })).message).toBe(
      'Nothing is reverted in this session',
    );
    const unknown = { sessionID, messageID: 'msg_unknown' };
    expect((await fail('opencode_session_revert', unknown)).message).toMatch(/no prompt/);
  });
});
