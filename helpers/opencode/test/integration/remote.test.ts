import { existsSync } from 'node:fs';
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
  /** The clones to a directory that are running. */
  const clones = async (directory: string) => {
    const { data: path } = await remotes.client.path.get();
    const { data } = await remotes.client.v2.pty.list({ location: { directory: path?.home } });
    return data?.data.filter(({ args }) => args.includes(directory));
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
    expect(await clones(join(deps.root, repo))).toEqual([]);
    await expect.poll(() => existsSync(join(deps.root, repo))).toBe(false);
  });

  it('stops cloning when it is aborted', async () => {
    const controller = new AbortController();
    const slow = { ...deps, remoteUrl: (repo: string) => `${url}/${repo}` };
    const repo = 'dacbd/aborted';
    const running = () => clones(join(deps.root, repo));
    const attempt = ensureProject(slow, { repo, signal: controller.signal });
    const outcome = expect(attempt).rejects.toMatchObject({ name: 'AbortError' });
    await expect.poll(running, { timeout: 10_000 }).toHaveLength(1);
    controller.abort();
    await outcome;
    await expect.poll(running).toEqual([]);
  });

  it('waits for a clone that someone else has started', async () => {
    const repo = await remotes.createRemote('waiting');
    const directory = join(deps.root, repo);
    const { data } = await remotes.client.path.get();
    const home = data?.home;
    // Does nothing but look like a clone for as long as it runs.
    const args = ['clone', '--', `${url}/${repo}`, directory];
    const other = await remotes.client.v2.pty.create({
      location: { directory: home },
      cwd: home,
      command: 'git',
      args,
    });
    let settled = false;
    const attempt = ensureProject(deps, { repo }).finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(settled).toBe(false);
    await remotes.client.v2.pty.remove({
      ptyID: other.data?.data.id ?? '',
      location: { directory: home },
    });
    await expect.poll(() => existsSync(directory)).toBe(false);
    expect(await attempt).toMatchObject({ directory, cloned: true });
  });
});
