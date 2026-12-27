import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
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

describe('ensureProject', () => {
  it('clones a repository once', async () => {
    const repo = await server.createRemote('fresh');
    const directory = join(deps.root, repo);
    const first = await ensureProject(deps, { repo });
    expect(first).toEqual({ repo, directory, projectID: expect.any(String), cloned: true });
    expect(existsSync(join(directory, 'README.md'))).toBe(true);

    await writeFile(join(directory, 'own.txt'), 'x');
    expect(await ensureProject(deps, { repo })).toEqual({ ...first, cloned: false });
    expect(await readFile(join(directory, 'own.txt'), 'utf8')).toBe('x');
    // Nothing temporary is left.
    expect(await readdir(deps.root)).toEqual(['dacbd']);
  });

  it('uses one clone for several callers at the same time', async () => {
    const repo = await server.createRemote('busy');
    const projects = await Promise.all(Array.from({ length: 5 }, () => ensureProject(deps, { repo })));
    expect(new Set(projects.map(({ directory }) => directory))).toEqual(new Set([join(deps.root, repo)]));
    expect(new Set(projects.map(({ projectID }) => projectID)).size).toBe(1);
    expect(git(join(deps.root, repo), 'status', '--porcelain')).toBe('');
    expect(await readdir(deps.root)).toEqual(['dacbd']);
  });

  it('finds a clone that was opened somewhere else', async () => {
    const repo = await server.createRemote('elsewhere');
    const directory = join(await createDirectory('home'), 'elsewhere');
    git(server.remotes, 'clone', '--quiet', server.remoteUrl(repo), directory);
    await server.client.location.get({ location: { directory } });
    expect(await ensureProject(deps, { repo })).toMatchObject({ directory, cloned: false });
  });

  it('does not take a repository of another owner for it', async () => {
    const repo = await server.createRemote('shared-name');
    const directory = join(await createDirectory('home'), 'shared-name');
    git(server.remotes, 'clone', '--quiet', server.remoteUrl(repo), directory);
    git(directory, 'remote', 'set-url', 'origin', 'https://github.com/other/shared-name.git');
    await server.client.location.get({ location: { directory } });
    expect(await ensureProject(deps, { repo })).toMatchObject({ cloned: true });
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
      details: {
        reason: 'CloneFailed',
        message: expect.stringMatching(/exit code 128.*does not (exist|appear)/s),
      },
    });
    expect(existsSync(join(deps.root, repo))).toBe(false);
  });

  it('checks its input', async () => {
    await expect(ensureProject(deps, { repo: '../x' })).rejects.toThrow(/Invalid repository/);
    await expect(ensureProject({ ...deps, root: 'projects' }, { repo: 'a/b' })).rejects.toThrow(/absolute/);
  });
});
