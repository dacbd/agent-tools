import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { toolCaller } from '../../../../tool/opencode/test/helpers.js';
import { script } from '../../../../tool/opencode/test/integration/model.js';
import { createCodeSession } from '../../src/index.js';
import { setupRemotes } from './server.js';

let server: Awaited<ReturnType<typeof setupRemotes>>;
let deps: Awaited<ReturnType<typeof server.createDeps>>;
beforeAll(async () => {
  server = await setupRemotes();
});
beforeEach(async () => {
  deps = await server.createDeps();
});

describe('createCodeSession', () => {
  it('is ready for a prompt in a repository that is new to the server', async () => {
    const repo = await server.createRemote('session');
    const { sessionID, ...session } = await createCodeSession(deps, { repo, title: 'Task' });
    const directory = join(deps.root, repo);
    expect(session).toMatchObject({ directory, project: { repo, directory, cloned: true } });

    const { ok } = toolCaller({ client: server.client });
    const prompt = script({ tool: 'bash', command: 'cat README.md', description: 'Look' }, 'Done');
    await ok('opencode_session_prompt', { sessionID, prompt });
    const { sessions } = await ok('opencode_session_wait', { sessionIDs: [sessionID], timeoutSeconds: 15 });
    expect(sessions[0]).toMatchObject({ title: 'Task', directory, state: 'finished', lastReply: 'Done' });
  });

  it('gives sessions that start together a worktree each', async () => {
    const repo = await server.createRemote('parallel');
    const sessions = await Promise.all(
      ['one', 'two'].map((worktree) => createCodeSession(deps, { repo, worktree })),
    );
    expect(sessions.map(({ branch }) => branch)).toEqual(['opencode/one', 'opencode/two']);
    expect(new Set(sessions.map(({ directory }) => directory)).size).toBe(2);
    for (const { directory, project } of sessions) {
      expect(directory).not.toBe(project.directory);
      expect(existsSync(join(directory, 'README.md'))).toBe(true);
    }
  });
});
