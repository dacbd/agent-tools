import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeAll, describe, expect, inject, it } from 'vitest';
import { connect, toolCaller } from '../helpers.js';
import { script } from './model.js';
import { setupProject } from './project.js';

let project: Awaited<ReturnType<typeof setupProject>>;
let other: Awaited<ReturnType<typeof setupProject>>;
beforeAll(async () => {
  project = await setupProject('first');
  other = await setupProject('second');
});

const sessionIDs = ({ sessions }: { sessions: { sessionID: string }[] }) =>
  sessions.map(({ sessionID }) => sessionID);

describe('several projects', () => {
  it('runs sessions in different projects at the same time', async () => {
    const { ok } = project;
    const ids = await Promise.all(
      [project, other].map(({ directory, start }) =>
        start([{ tool: 'write', filePath: join(directory, 'done.txt'), content: 'x' }, `Did ${directory}`]),
      ),
    );
    const { sessions } = await ok('opencode_session_wait', { sessionIDs: ids });
    expect(sessions).toMatchObject(
      [project, other].map(({ directory }) => ({ directory, lastReply: `Did ${directory}` })),
    );
    for (const { directory } of [project, other]) expect(existsSync(join(directory, 'done.txt'))).toBe(true);

    const { projects } = await ok('opencode_project_list');
    const directories = projects.map(({ directory }: { directory: string }) => directory);
    expect(directories).toEqual(expect.arrayContaining([project.directory, other.directory]));

    const everywhere = sessionIDs(await ok('opencode_session_list', { limit: 100 }));
    expect(everywhere).toEqual(expect.arrayContaining(ids));
    const here = sessionIDs(await ok('opencode_session_list', { directory: project.directory }));
    expect(here).toContain(ids[0]);
    expect(here).not.toContain(ids[1]);
  });

  it('is not confused by a client with a default directory', async () => {
    const client = connect(inject('url'), inject('password'), other.directory);
    const tools = toolCaller({ client });
    const { directory } = project;
    const { sessionID } = await tools.ok('opencode_session_start', { directory, prompt: script('Hi') });
    const { sessions } = await tools.ok('opencode_session_wait', { sessionIDs: [sessionID] });
    expect(sessions[0]).toMatchObject({ directory, state: 'finished', lastReply: 'Hi' });
  });

  it('works in a directory without Git', async () => {
    const { ok, fail, start, wait } = project;
    const directory = join(inject('projects'), 'plain');
    await mkdir(directory);
    const id = await start(['Fine'], { directory });
    expect(await wait(id)).toMatchObject({ directory, state: 'finished' });
    expect(await ok('opencode_session_diff', { sessionID: id })).toEqual({ prompts: [] });
    expect((await fail('opencode_project_diff', { directory })).message).toMatch(/not in a Git repository/);
    const error = await fail('opencode_session_start', { directory, prompt: 'x', worktree: 'w' });
    expect(error.message).toMatch(/only supported for git/);
  });
});

describe('worktrees', () => {
  it('works in a worktree and removes it', async () => {
    const { directory, fail, ok, wait } = project;
    const steps = [{ tool: 'bash', command: 'cat README.md; echo > own.txt', description: 'Look' }, 'Done'];
    const { sessionID, ...started } = await ok('opencode_session_start', {
      directory,
      prompt: script(...steps),
      worktree: 'New feature',
    });
    expect(started.branch).toBe('opencode/new-feature');
    expect(started.directory).not.toBe(directory);
    await wait(sessionID);
    // The files were there from the start.
    const { messages } = await ok('opencode_session_messages', { sessionID, includeToolOutput: true });
    expect(messages[1].tools[0].output).toContain('# first');
    expect(existsSync(join(started.directory, 'own.txt'))).toBe(true);
    expect(existsSync(join(directory, 'own.txt'))).toBe(false);
    expect(sessionIDs(await ok('opencode_session_list', { directory }))).toContain(sessionID);

    await ok('opencode_session_prompt', { sessionID, prompt: script({ hang: true }) });
    const input = { directory: started.directory };
    expect(await fail('opencode_worktree_remove', input)).toMatchObject({ reason: 'Conflict' });
    await ok('opencode_session_abort', { sessionID });
    expect(await ok('opencode_worktree_remove', input)).toEqual({ removed: started.directory });
    expect(existsSync(started.directory)).toBe(false);
  });

  it('never removes anything else', async () => {
    const { directory, fail, start, wait } = project;
    // opencode sees another clone as part of the same project.
    const clone = join(inject('projects'), 'clone');
    execFileSync('git', ['clone', '--quiet', directory, clone], {
      env: { PATH: process.env.PATH, HOME: directory, GIT_CONFIG_NOSYSTEM: '1' },
    });
    await wait(await start(['Hi'], { directory: clone }));
    const { projects } = await project.ok('opencode_project_list');
    const listed = projects.find((entry: { directory: string }) => entry.directory === directory);
    expect(listed.otherDirectories).toContain(clone);

    for (const target of [clone, directory, inject('projects')]) {
      const error = await fail('opencode_worktree_remove', { directory: target });
      expect(error.message).toMatch(/not a worktree that opencode created/);
      expect(existsSync(target)).toBe(true);
    }
  });
});

describe('what a project offers', () => {
  it('lists agents and commands', async () => {
    const { directory, ok } = project;
    const { agents } = await ok('opencode_agent_list', { directory });
    expect(agents.map(({ name }: { name: string }) => name)).toEqual(['build', 'plan']);
    const { commands } = await ok('opencode_command_list', { directory });
    expect(commands).toContainEqual(expect.objectContaining({ name: 'review', source: 'command' }));
  });

  it('lists models without the API key of their provider', async () => {
    const { directory, ok } = project;
    const result = await ok('opencode_model_list', { directory });
    expect(result).toEqual({
      models: [
        { model: 'scripted/scripted', name: 'Scripted', contextTokens: 100_000, defaultOfProvider: true },
      ],
    });
    expect(await ok('opencode_model_list', { directory, search: 'other' })).toEqual({ models: [] });
  });

  it('shows changes that no session made', async () => {
    const { directory, ok } = other;
    await writeFile(join(directory, 'README.md'), '# changed\n');
    const { branch, files } = await ok('opencode_project_diff', { directory, file: 'README.md' });
    expect(branch).toBe('main');
    expect(files).toMatchObject([
      { file: 'README.md', status: 'modified', patch: expect.stringContaining('+# changed') },
    ]);
  });
});
