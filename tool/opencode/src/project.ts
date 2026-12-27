import { badRequest, ToolError } from '@agent-tools/core';
import type { Worktree } from '@opencode-ai/sdk/v2/client';
import type { OpencodeApi } from './client.js';

const WORKTREE_TIMEOUT_MS = 60_000;

/**
 * Checks a directory before anything is started in it. opencode accepts any
 * path, and then has a coding agent work in a directory that does not exist.
 */
export async function checkDirectory(client: OpencodeApi, path: string): Promise<string> {
  if (!/^(\/|[A-Za-z]:[\\/])/.test(path)) {
    throw badRequest(`"${path}" is not an absolute path`, 'opencode_project_list shows the known projects');
  }
  const directory = path.replace(/(?<=[^:])[\\/]+$/, '');
  try {
    await client.call((sdk, options) => sdk.v2.fs.list({ location: { directory }, path: '' }, options));
  } catch (error) {
    if (!(error instanceof ToolError) || error.details.reason !== 'UnknownError') throw error;
    throw new ToolError({
      reason: 'DirectoryNotFound',
      message: `The server cannot open the directory "${directory}"`,
      hint: 'It has to exist on the server. opencode_project_list shows the known projects',
    });
  }
  return directory;
}

/** Creates a Git worktree, and returns once its files are there. */
export async function createWorktree(
  client: OpencodeApi,
  directory: string,
  name: string,
): Promise<Worktree> {
  const done = new AbortController();
  const signal = AbortSignal.any([client.timeout(WORKTREE_TIMEOUT_MS), done.signal]);
  try {
    // Files are checked out in the background, and only an event tells when that is done.
    const { stream } = await client.sdk.global.event({ signal });
    // The first event confirms the connection, so that the ones to come are not missed.
    await stream.next();
    client.signal?.throwIfAborted();
    const worktree = await client.call((sdk, options) =>
      sdk.worktree.create({ directory, worktreeCreateInput: { name } }, options),
    );
    for await (const { directory: source, payload } of stream) {
      if (source !== worktree.directory) continue;
      if (payload.type === 'worktree.ready') return worktree;
      if (payload.type === 'worktree.failed') {
        throw new ToolError({ reason: 'WorktreeFailed', message: payload.properties.message });
      }
    }
    client.signal?.throwIfAborted();
    throw new ToolError({
      reason: 'Timeout',
      message: `The worktree ${worktree.directory} was created, but its files were not ready in time`,
    });
  } finally {
    done.abort();
  }
}
