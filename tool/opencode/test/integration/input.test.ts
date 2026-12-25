import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { script } from './model.js';
import { setupProject } from './project.js';

let project: Awaited<ReturnType<typeof setupProject>>;
beforeAll(async () => {
  project = await setupProject('input');
});

const touch = (file: string) => ({ tool: 'bash', command: `touch ${file}`, description: 'Create a file' });

describe('permissions', () => {
  it('approves a request once', async () => {
    const { directory, ok, startRestricted, wait } = project;
    const sessionID = await startRestricted([touch('one'), touch('two'), 'Done']);
    const { state, permissions } = await wait(sessionID);
    expect(state).toBe('needs_input');
    expect(permissions).toEqual([
      {
        permissionID: expect.stringMatching(/^per_/),
        permission: 'bash',
        patterns: ['touch one'],
        details: { command: 'touch one' },
      },
    ]);
    const { permissionID } = permissions[0];
    await ok('opencode_permission_approve', { sessionID, permissionID });

    // The next command is asked for again, so the approval did not become a rule.
    const next = (await wait(sessionID)).permissions[0];
    expect(next.patterns).toEqual(['touch two']);
    expect(existsSync(join(directory, 'one'))).toBe(true);
    await ok('opencode_permission_approve', { sessionID, permissionID: next.permissionID });
    expect(await wait(sessionID)).toMatchObject({ state: 'finished', lastReply: 'Done' });
  });

  it('refuses a request with a message', async () => {
    const { directory, fail, ok, startRestricted, wait } = project;
    const sessionID = await startRestricted([touch('refused'), 'I did something else']);
    const { permissionID } = (await wait(sessionID)).permissions[0];
    const input = { sessionID, permissionID, message: 'Only read files' };
    await ok('opencode_permission_reject', input);
    expect(await wait(sessionID)).toMatchObject({ state: 'finished', lastReply: 'I did something else' });
    expect(existsSync(join(directory, 'refused'))).toBe(false);
    const { messages } = await ok('opencode_session_messages', { sessionID });
    expect(messages[1].tools[0]).toMatchObject({
      status: 'error',
      error: expect.stringMatching(/Only read/),
    });

    const error = await fail('opencode_permission_reject', input);
    expect(error).toMatchObject({ code: 404, message: expect.stringContaining('not waiting') });
  });

  it('finds what a subagent is waiting for', async () => {
    const { ok, start, wait } = project;
    const prompt = script({ tool: 'read', filePath: '/etc/hostname' }, 'Read it');
    const id = await start([
      { tool: 'task', description: 'Look', prompt, subagent_type: 'general' },
      // Aborting ends the subagent first, so the session itself may get to its next step.
      { hang: true },
    ]);
    const other = await start([{ hang: true }]);
    const { permissions } = await wait(id);
    expect(permissions).toMatchObject([{ permission: 'external_directory', patterns: ['/etc/*'] }]);
    expect(await ok('opencode_session_get', { sessionID: other })).toMatchObject({ state: 'working' });

    // The request of the subagent stays listed after this, but is not waited for any more.
    expect(await ok('opencode_session_abort', { sessionID: id })).toMatchObject({ state: 'stopped' });
    await ok('opencode_session_abort', { sessionID: other });
  });
});

describe('questions', () => {
  const questions = [
    {
      question: 'Which color?',
      header: 'Color',
      options: [
        { label: 'Red', description: 'Like a tomato' },
        { label: 'Blue', description: 'Like the sky' },
      ],
    },
    { question: 'Which name?', header: 'Name', options: [{ label: 'Bob', description: 'Short' }] },
  ];

  it('answers them', async () => {
    const { fail, ok, start, wait } = project;
    const sessionID = await start([{ tool: 'question', questions }, 'Thanks']);
    const report = await wait(sessionID);
    expect(report).toMatchObject({ state: 'needs_input', questions: [{ questions }] });
    const { questionID } = report.questions[0];

    const incomplete = await fail('opencode_question_answer', { sessionID, questionID, answers: [['Red']] });
    expect(incomplete.message).toBe('Expected 2 answers, one for each question');

    const answers = [['Blue'], ['Something longer']];
    await ok('opencode_question_answer', { sessionID, questionID, answers });
    expect(await wait(sessionID)).toMatchObject({ state: 'finished', lastReply: 'Thanks' });
    const { messages } = await ok('opencode_session_messages', { sessionID, includeToolOutput: true });
    expect(messages[1].tools[0].output).toMatch(/Blue.*Something longer/s);

    const error = await fail('opencode_question_answer', { sessionID, questionID, answers });
    expect(error.reason).toBe('NotFound');
  });
});
