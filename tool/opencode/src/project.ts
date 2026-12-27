import { badRequest, ToolError } from '@agent-tools/core';
import type { OpencodeApi } from './client.js';
import { git } from './command.js';

const LOAD_TIMEOUT_MS = 20_000;

/**
 * Checks a directory before anything is started in it. opencode accepts any
 * path for a session, and only fails once it is prompted.
 */
export async function checkDirectory(client: OpencodeApi, path: string): Promise<string> {
  if (!/^(\/|[A-Za-z]:[\\/])/.test(path)) {
    throw badRequest(`"${path}" is not an absolute path`, 'opencode_project_list shows the known projects');
  }
  const directory = path.replace(/(?<=[^:])[\\/]+$/, '');
  try {
    await getLocation(client, directory);
  } catch (error) {
    if (!(error instanceof ToolError) || error.details.reason !== 'LocationNotFoundError') throw error;
    throw new ToolError({
      reason: 'DirectoryNotFound',
      message: `The server cannot open the directory "${directory}"`,
      hint: 'It has to exist on the server. opencode_project_list shows the known projects',
    });
  }
  return directory;
}

/** Has opencode open a directory, and tells which project it belongs to. */
export const getLocation = (client: OpencodeApi, directory: string) =>
  client.call((sdk, options) => sdk.location.get({ location: { directory } }, options));

/**
 * Waits until opencode has loaded a directory. Until then, it says that there
 * are no agents, models, commands and branches.
 */
export async function waitUntilLoaded(client: OpencodeApi, directory: string): Promise<void> {
  const location = { directory };
  const deadline = Date.now() + LOAD_TIMEOUT_MS;
  while (true) {
    // Most of what a project offers comes from built-in plugins, which are listed when all of them are ready.
    const { data } = await client.call((sdk, options) => sdk.plugin.list({ location }, options));
    if (data.length > 0) return;
    if (Date.now() > deadline) {
      throw new ToolError({ reason: 'Timeout', message: `opencode did not load "${directory}" in time` });
    }
    await client.pause(100);
  }
}

export interface Worktree {
  directory: string;
  branch: string;
}

/** Creates a Git worktree on a branch of its own, and runs the setup script of the project if it has one. */
export async function createWorktree(
  client: OpencodeApi,
  directory: string,
  {
    name,
    commit = 'HEAD',
    branch,
  }: { name: string; commit?: string | undefined; branch?: string | undefined },
): Promise<Worktree> {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  if (!slug) throw badRequest(`"${name}" cannot be the name of a worktree`);
  const { project } = await getLocation(client, directory);
  // What opencode calls a branch is any commit to check out. It does not create a branch.
  const request = { projectID: project.id, from: directory, branch: commit, name: slug };
  const worktree = await client.callOnce((sdk, options) => sdk.worktree.create(request, options));
  // If the name was taken, opencode has added a number to it.
  const own = branch ?? `opencode/${worktree.directory.split(/[\\/]/).at(-1)}`;
  try {
    await git(client, worktree.directory, 'switch', '--quiet', '--create', own);
  } catch (error) {
    await removeWorktree(client, project.id, worktree.directory).catch(() => {});
    throw error;
  }
  return { directory: worktree.directory, branch: own };
}

/** Only for worktrees that opencode has created, because it keeps a list of them. */
export const removeWorktree = (client: OpencodeApi, projectID: string, directory: string) =>
  client.callOnce((sdk, options) => sdk.worktree.remove({ projectID, directory, force: true }, options));
