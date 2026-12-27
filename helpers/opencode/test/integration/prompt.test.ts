import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { type Step, script } from '../../../../tool/opencode/test/integration/model.js';
import { createCodeSession, runCommand, runPrompt, stopSession } from '../../src/index.js';
import { setupRemotes } from './server.js';

let server: Awaited<ReturnType<typeof setupRemotes>>;
let deps: Awaited<ReturnType<typeof server.createDeps>>;
let repo: string;
beforeAll(async () => {
  server = await setupRemotes();
  deps = await server.createDeps();
  repo = await server.createRemote('prompts');
});

const start = async () => (await createCodeSession(deps, { repo })).sessionID;
const run = (sessionID: string, steps: Step[], signal?: AbortSignal) =>
  runPrompt(deps, { sessionID, prompt: script(...steps), signal });

describe('runPrompt', () => {
  it('returns the reply to each prompt, however long it is', async () => {
    const sessionID = await start();
    const long = 'x'.repeat(50_000);
    expect(await run(sessionID, [{ tool: 'shell', command: 'true' }, long])).toBe(long);
    expect(await run(sessionID, ['Second'])).toBe('Second');
  });

  it('waits for subagents that work in the background', async () => {
    const sessionID = await start();
    const file = join(deps.root, repo, 'from-subagent.txt');
    const prompt = script({ tool: 'shell', command: `sleep 2; touch ${file}` }, 'Made it');
    const subagent = { tool: 'subagent', agent: 'general', description: 'Make', prompt };
    // What the model says once the subagent has reported back.
    expect(await run(sessionID, [subagent, 'Started it'])).toBe('Done.');
    expect(existsSync(file)).toBe(true);
  });

  it('goes on without permissions and answers', async () => {
    const sessionID = await start();
    const options = [{ label: 'Red', description: 'Like a tomato' }];
    const steps: Step[] = [
      { tool: 'read', path: join(deps.root, repo, '.env') },
      { tool: 'question', questions: [{ question: 'Which color?', header: 'Color', options }] },
      'Went on',
    ];
    expect(await run(sessionID, steps)).toBe('Went on');
    const { data } = await server.client.message.list({ sessionID, type: 'assistant' });
    expect(JSON.stringify(data)).toContain('Nobody is there to answer');
  });

  it('throws when the session fails', async () => {
    await expect(run(await start(), [{ fail: 'No credit left' }])).rejects.toMatchObject({
      details: { reason: 'SessionFailed', message: 'No credit left' },
    });
  });

  it('throws when someone else stops the session', async () => {
    const sessionID = await start();
    const outcome = expect(run(sessionID, [{ hang: true }])).rejects.toMatchObject({
      details: { reason: 'SessionStopped' },
    });
    await expect.poll(() => server.client.session.active(), { timeout: 5_000 }).toHaveProperty(sessionID);
    await stopSession(deps, { sessionID });
    await outcome;
  });

  it('stops everything when it is aborted', async () => {
    const sessionID = await start();
    const controller = new AbortController();
    const subagent = { tool: 'subagent', agent: 'general', description: 'Wait' };
    const steps: Step[] = [{ ...subagent, prompt: script({ hang: true }) }, { hang: true }];
    const outcome = expect(run(sessionID, steps, controller.signal)).rejects.toThrow('cancelled');
    const children = async () => (await server.client.session.list({ parentID: sessionID })).data;
    await expect.poll(children, { timeout: 5_000 }).toHaveLength(1);
    controller.abort(new Error('cancelled'));
    await outcome;
    const active = await server.client.session.active();
    for (const { id } of [{ id: sessionID }, ...(await children())]) expect(active).not.toHaveProperty(id);
  });
});

describe('runCommand', () => {
  it('passes on arguments and variables as they are, and returns all output', async () => {
    const args = [`it's`, '$HOME `id` "x" \\', 'a\nb', ''];
    const print = ['sh', '-c', 'printf "<%s>" "$@"; printf %s "$NAME"; exit 3', 'sh', ...args] as const;
    expect(await runCommand(deps, { command: ['sh', ...print.slice(1)], env: { NAME: '$x y' } })).toEqual({
      exitCode: 3,
      output: `${args.map((arg) => `<${arg}>`).join('')}$x y`,
    });
    const { output } = await runCommand(deps, { command: ['seq', '100000'], directory: deps.root });
    expect(output.trim().split('\n')).toHaveLength(100_000);
  });

  it('stops a command after the timeout, or when it is aborted', async () => {
    const running = async (command: string) =>
      (await server.client.shell.list()).data.filter((shell) => shell.command.includes(command));
    await expect(runCommand(deps, { command: ['sleep', '61'], timeoutSeconds: 1 })).rejects.toMatchObject({
      details: { reason: 'Timeout' },
    });
    const signal = AbortSignal.timeout(1_000);
    await expect(runCommand(deps, { command: ['sleep', '62'], signal })).rejects.toThrow(/timeout/i);
    for (const command of ['61', '62']) expect(await running(`'${command}'`)).toEqual([]);
  });
});
