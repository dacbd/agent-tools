import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ensureProject } from '../../src/index.js';
import { setupRemotes } from './server.js';

let remotes: Awaited<ReturnType<typeof setupRemotes>>;
let deps: Awaited<ReturnType<typeof remotes.createDeps>>;
beforeAll(async () => {
  remotes = await setupRemotes();
});
beforeEach(async () => {
  deps = await remotes.createDeps();
});

describe('a remote that does not cooperate', () => {
  let server: Server;
  let url: string;
  beforeAll(async () => {
    server = createServer((request, response) => {
      if (request.url?.startsWith('/dacbd/private')) {
        response.writeHead(401, { 'www-authenticate': 'Basic realm="Git"' }).end();
      }
      // Never answers anything else.
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });
  /** The clones of a repository that are running. */
  const clones = async (repo: string) => {
    const { data } = await remotes.client.shell.list();
    return data.filter(({ command, status }) => status === 'running' && command.includes(`${url}/${repo}`));
  };

  it('does not wait for a password', async () => {
    const attempt = ensureProject(
      { ...deps, remoteUrl: (repo) => `${url}/${repo}` },
      { repo: 'dacbd/private' },
    );
    await expect(attempt).rejects.toMatchObject({ details: { reason: 'CloneFailed' } });
  });

  it('stops cloning after the timeout, and cleans up', async () => {
    const slow = { ...deps, remoteUrl: (repo: string) => `${url}/${repo}`, cloneTimeoutSeconds: 1 };
    const repo = 'dacbd/slow';
    await expect(ensureProject(slow, { repo })).rejects.toMatchObject({ details: { reason: 'Timeout' } });
    expect(await clones(repo)).toEqual([]);
    expect(existsSync(join(deps.root, repo))).toBe(false);
    expect(await readdir(deps.root)).toEqual([]);
  });

  it('stops cloning when it is aborted', async () => {
    const controller = new AbortController();
    const slow = { ...deps, remoteUrl: (repo: string) => `${url}/${repo}` };
    const repo = 'dacbd/aborted';
    const running = () => clones(repo);
    const attempt = ensureProject(slow, { repo, signal: controller.signal });
    const outcome = expect(attempt).rejects.toMatchObject({ name: 'AbortError' });
    await expect.poll(running, { timeout: 10_000 }).toHaveLength(1);
    controller.abort();
    await outcome;
    await expect.poll(running).toEqual([]);
  });
});
