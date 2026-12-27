import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { inject } from 'vitest';
import { connect } from '../../../../tool/opencode/test/helpers.js';
import { createProject } from '../../../../tool/opencode/test/integration/server.js';

export const git = (directory: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd: directory,
    env: { PATH: process.env.PATH, HOME: directory, GIT_CONFIG_NOSYSTEM: '1' },
    encoding: 'utf8',
  });

/** Connects to the server, with a directory that stands in for GitHub. */
export async function setupRemotes() {
  const client = connect(inject('url'), inject('password'));
  const remotes = await createDirectory('remotes');
  await mkdir(join(remotes, 'dacbd'));
  const remoteUrl = (repo: string) => `file://${join(remotes, repo)}`;
  return {
    client,
    remotes,
    remoteUrl,
    async createRemote(name: string): Promise<string> {
      await createProject(join(remotes, 'dacbd'), name);
      return `dacbd/${name}`;
    },
    /** Commits everything in a repository together with a new file, and returns the SHA. */
    commit(directory: string, file: string): string {
      writeFileSync(join(directory, file), 'x');
      git(directory, 'add', '--all');
      const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com'];
      git(directory, ...identity, 'commit', '--quiet', '--message=More');
      return git(directory, 'rev-parse', 'HEAD').trim();
    },
    /** What the helpers need, with a root of its own. */
    createDeps: async () => ({ client, remoteUrl, root: await createDirectory('root') }),
  };
}

export const createDirectory = (name: string) => mkdtemp(join(inject('projects'), `${name}-`));
