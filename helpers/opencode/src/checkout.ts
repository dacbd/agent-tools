import { ToolError } from '@agent-tools/core';
import type { OpencodeApi } from '@agent-tools/opencode/api';
import type { FileSystemEntry } from '@opencode-ai/sdk/v2/client';
import { isSameRemote, originOf } from './remote.js';

export function splitPath(path: string): { parent: string; name: string } {
  const [, parent = '', name = ''] = /^(.*)[\\/]([^\\/]*)$/.exec(path) ?? [];
  return { parent: parent || '/', name };
}

/**
 * Tells whether a directory has a finished clone of the repository at `url`.
 * Returns false if there is nothing yet, and throws if something else is there.
 *
 * Everything is looked up from the parent directory: opencode remembers what a
 * directory was when it was first used, so one that is used before it is cloned
 * to would be taken for a directory without Git from then on.
 */
export async function hasCheckout(api: OpencodeApi, directory: string, url: string): Promise<boolean> {
  const { parent, name } = splitPath(directory);
  if (!(await exists(api, parent, name))) return false;
  const files = await list(api, parent, name);
  if (files.length === 0) return false;

  const origin = files.some(({ path, type }) => path === `${name}/.git/` && type === 'directory')
    ? originOf(await read(api, parent, `${name}/.git/config`))
    : undefined;
  if (!origin || !isSameRemote(origin, url)) {
    throw new ToolError({
      reason: 'Conflict',
      message: `"${directory}" exists on the server, but is not a clone of the repository`,
      hint: 'Move it away, or have repositories cloned to another root',
    });
  }

  // Git writes the index last, so without it the files are not all there.
  const gitFiles = await list(api, parent, `${name}/.git`);
  if (!gitFiles.some(({ path }) => path === `${name}/.git/index`)) {
    throw new ToolError({
      reason: 'Incomplete',
      message: `The clone in "${directory}" has no files checked out`,
      hint: 'If the repository has no commits yet, add one. Otherwise cloning was interrupted or failed halfway: delete the directory on the server and try again',
    });
  }
  return true;
}

/** Finds a clone among the projects that were opened on the server before. */
export async function findKnownCheckout(
  api: OpencodeApi,
  repo: string,
  url: string,
): Promise<string | undefined> {
  const projects = await api.call((sdk, options) => sdk.project.list({}, options));
  const wanted = splitPath(repo).name.toLowerCase();
  const directories = projects
    .sort((a, b) => b.time.updated - a.time.updated)
    // The others are more clones of the same repository, and worktrees.
    .flatMap(({ worktree, sandboxes }) => [worktree, ...sandboxes])
    // Looking into a directory makes opencode load it, so leave out those of other projects.
    .filter((directory) => splitPath(directory).name.toLowerCase() === wanted);
  for (const directory of directories) {
    try {
      if (await hasCheckout(api, directory, url)) return directory;
    } catch (error) {
      if (!(error instanceof ToolError)) throw error;
      // Not a usable clone of this repository, which is fine here.
    }
  }
  return undefined;
}

/**
 * Tells whether there is anything at a path. Only list files where this is true: once opencode
 * has failed to list files under a directory that does not exist, it keeps failing after it does.
 */
async function exists(api: OpencodeApi, directory: string, path: string): Promise<boolean> {
  try {
    // What is missing reads as an empty file.
    return (await read(api, directory, path)) !== '';
  } catch (error) {
    // All that opencode says when it is asked to read a directory.
    if (error instanceof ToolError && error.details.reason === 'UnknownError') return true;
    throw error;
  }
}

/** The paths are relative to `directory`, and those of directories end with a slash. */
async function list(api: OpencodeApi, directory: string, path: string): Promise<FileSystemEntry[]> {
  const request = { location: { directory }, path };
  return (await api.call((sdk, options) => sdk.v2.fs.list(request, options))).data;
}

async function read(api: OpencodeApi, directory: string, path: string): Promise<string> {
  const { content } = await api.call((sdk, options) => sdk.file.read({ directory, path }, options));
  return content;
}
