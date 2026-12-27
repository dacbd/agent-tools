import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ensureProject } from '../../src/index.js';
import { createDirectory, git, setupRemotes } from './server.js';

let server: Awaited<ReturnType<typeof setupRemotes>>;
let deps: Awaited<ReturnType<typeof server.createDeps>>;
beforeAll(async () => {
  server = await setupRemotes();
});
beforeEach(async () => {
  deps = await server.createDeps();
});

/** Counts how often something is cloned to a directory from now on. */
async function watchClones(directory: string) {
  const controller = new AbortController();
  const { stream } = await server.client.global.event({ signal: controller.signal });
  await stream.next();
  let count = 0;
  const reading = (async () => {
    for await (const { payload } of stream) {
      if (payload.type === 'pty.created' && payload.properties.info.args.includes(directory)) count++;
    }
  })().catch(() => {});
  return async () => {
    controller.abort();
    await reading;
    return count;
  };
}

describe('ensureProject', () => {
  it('clones a repository once', async () => {
    const repo = await server.createRemote('fresh');
    const directory = join(deps.root, repo);
    const stopFirst = await watchClones(directory);
    const first = await ensureProject(deps, { repo });
    expect(await stopFirst()).toBe(1);
    expect(first).toEqual({ repo, directory, projectID: expect.any(String), cloned: true });
    expect(first.projectID).not.toBe('global');
    expect(existsSync(join(directory, 'README.md'))).toBe(true);

    await writeFile(join(directory, 'own.txt'), 'x');
    const stop = await watchClones(directory);
    expect(await ensureProject(deps, { repo })).toEqual({ ...first, cloned: false });
    expect(await stop()).toBe(0);
    expect(await readFile(join(directory, 'own.txt'), 'utf8')).toBe('x');
  });

  it('clones once for several callers at the same time', async () => {
    const repo = await server.createRemote('busy');
    const projects = await Promise.all(Array.from({ length: 5 }, () => ensureProject(deps, { repo })));
    expect(new Set(projects.map(({ directory }) => directory))).toEqual(new Set([join(deps.root, repo)]));
    expect(new Set(projects.map(({ projectID }) => projectID)).size).toBe(1);
    expect(git(join(deps.root, repo), 'status', '--porcelain')).toBe('');
  });

  it('finds a clone that was opened somewhere else', async () => {
    const repo = await server.createRemote('elsewhere');
    const directory = join(await createDirectory('home'), 'elsewhere');
    git(server.remotes, 'clone', '--quiet', server.remoteUrl(repo), directory);
    await server.client.project.current({ directory });
    expect(await ensureProject(deps, { repo })).toMatchObject({ directory, cloned: false });
  });

  it('does not take a repository of another owner for it', async () => {
    const repo = await server.createRemote('shared-name');
    const directory = join(await createDirectory('home'), 'shared-name');
    git(server.remotes, 'clone', '--quiet', server.remoteUrl(repo), directory);
    git(directory, 'remote', 'set-url', 'origin', 'https://github.com/other/shared-name.git');
    await server.client.project.current({ directory });
    expect(await ensureProject(deps, { repo })).toMatchObject({ cloned: true });
  });

  it('works when the directory was used before it was cloned to', async () => {
    const repo = await server.createRemote('stale');
    const directory = join(deps.root, repo);
    const { data } = await server.client.project.current({ directory });
    expect(data?.id).toBe('global');
    const { projectID } = await ensureProject(deps, { repo });
    expect(projectID).not.toBe('global');
  });

  it('leaves alone what is not a clone of the repository', async () => {
    const repo = await server.createRemote('taken');
    const directory = join(deps.root, repo);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'notes.txt'), 'x');
    await expect(ensureProject(deps, { repo })).rejects.toMatchObject({ details: { reason: 'Conflict' } });
    git(directory, 'init', '--quiet');
    git(directory, 'remote', 'add', 'origin', server.remoteUrl('dacbd/other'));
    await expect(ensureProject(deps, { repo })).rejects.toMatchObject({ details: { reason: 'Conflict' } });
    expect(existsSync(join(directory, 'notes.txt'))).toBe(true);
  });

  it('refuses a clone that was interrupted', async () => {
    const repo = await server.createRemote('partial');
    git(server.remotes, 'clone', '--quiet', '--no-checkout', server.remoteUrl(repo), join(deps.root, repo));
    await expect(ensureProject(deps, { repo })).rejects.toMatchObject({ details: { reason: 'Incomplete' } });
  });

  it('says so when there is no such repository', async () => {
    const repo = 'dacbd/missing';
    await expect(ensureProject(deps, { repo })).rejects.toMatchObject({
      details: { reason: 'CloneFailed', message: expect.stringContaining('git exited with code 128') },
    });
    expect(existsSync(join(deps.root, repo))).toBe(false);
  });

  it('checks its input', async () => {
    await expect(ensureProject(deps, { repo: '../x' })).rejects.toThrow(/Invalid repository/);
    await expect(ensureProject({ ...deps, root: 'projects' }, { repo: 'a/b' })).rejects.toThrow(/absolute/);
  });
});
