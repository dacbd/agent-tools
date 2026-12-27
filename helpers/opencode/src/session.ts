import { badRequest } from '@agent-tools/core';
import {
  checkNames,
  createWorktree,
  getLocation,
  git,
  type OpencodeApi,
  parseModel,
  removeWorktree as removeNative,
  runCommand,
  stopSession as stop,
} from '@agent-tools/opencode/api';
import type { SessionCreateInput } from '@opencode/client';
import { type Checkout, ensureCheckout, getRoot } from './checkout.js';
import { connect, type OpencodeDeps } from './deps.js';
import { checkOutForReading, fetchInto } from './git.js';
import type { EnsureProjectInput } from './project.js';

export type PermissionRules = NonNullable<SessionCreateInput['permissions']>;

export interface CreateCodeSessionInput extends EnsureProjectInput {
  /**
   * Work in a new Git worktree with this name, on a branch of its own. Without it, the session
   * shares the files of the clone with whoever else uses it.
   */
  worktree?: string | undefined;
  /**
   * What the worktree starts at, fetched from the remote: a branch, tag, commit SHA, or something like
   * `pull/1/head`. `HEAD` is the default branch. Without it, it starts at the last commit of the clone.
   */
  ref?: string | undefined;
  /** Name for the branch of the worktree. Defaults to `opencode/<name of the worktree>`. */
  branch?: string | undefined;
  /**
   * Only let the session read the files in its worktree, for code that is not trusted. It cannot run
   * commands, change files or use the network, and nothing that the repository configures is loaded.
   */
  readOnly?: boolean | undefined;
  /** Title of the session. Generated from the first prompt if left out. */
  title?: string | undefined;
  /** Defaults to the default agent of the server. */
  agent?: string | undefined;
  /** As `provider/model`. Defaults to the one of the agent. */
  model?: string | undefined;
  /** Rules that are added to those of the agent. The last one that matches counts. */
  permissions?: PermissionRules | undefined;
}

export interface CodeSession {
  sessionID: string;
  /** Where the files are: the worktree if there is one, or else the clone. */
  directory: string;
  /** Branch of the worktree. */
  branch?: string;
  project: Checkout;
}

const READ_ONLY: PermissionRules = [
  { action: '*', resource: '*', effect: 'deny' },
  // Subagents get the same rules.
  ...['read', 'glob', 'grep', 'subagent'].map((action) => ({
    action,
    resource: '*',
    effect: 'allow' as const,
  })),
];

/**
 * Creates a session for a repository that is ready for its first prompt,
 * whether the opencode server already has the repository or not.
 */
export async function createCodeSession(
  deps: OpencodeDeps,
  { repo, signal, worktree: name, ref, branch, readOnly, ...input }: CreateCodeSessionInput,
): Promise<CodeSession> {
  if (!name && (ref || branch || readOnly)) throw badRequest('ref, branch and readOnly need a worktree');
  if (readOnly && (branch || input.permissions)) {
    throw badRequest('branch and permissions cannot be combined with readOnly');
  }
  const api = connect(deps, signal);
  const project = await ensureCheckout(api, deps, repo);
  if (!name) {
    const { directory } = project;
    return { sessionID: await createSession(api, directory, input), directory, project };
  }

  const commit = ref && (await fetchInto(api, project.directory, ref));
  if (readOnly) return createReadOnly(api, deps, project, { ...input, name, commit });
  const worktree = await createWorktree(api, project.directory, { name, commit, branch });
  const session = { ...worktree, project };
  try {
    return { sessionID: await createSession(api, worktree.directory, input), ...session };
  } catch (error) {
    await removeWorktree(deps, session).catch(() => {});
    throw error;
  }
}

type SessionInput = Pick<CreateCodeSessionInput, 'title' | 'agent' | 'model' | 'permissions'>;

async function createReadOnly(
  api: OpencodeApi,
  deps: OpencodeDeps,
  project: Checkout,
  { name, commit = 'HEAD', ...input }: SessionInput & { name: string; commit: string | undefined },
): Promise<CodeSession> {
  if (!/^\w[\w.-]*$/.test(name)) throw badRequest(`"${name}" cannot be the name of a worktree`);
  // opencode runs the plugins and MCP servers that it finds in the directory of a session. So the session
  // gets a directory of its own, in which the files of the repository are one level further down.
  const parent = `${await getRoot(api, deps)}/.worktrees/${name}`;
  const directory = `${parent}/${project.repo.split('/').at(-1)}`;
  await runCommand(api, { command: ['mkdir', '-p', parent] });
  try {
    await checkOutForReading(api, project.directory, { directory, commit });
    const sessionID = await createSession(api, parent, { ...input, permissions: READ_ONLY });
    return { sessionID, directory, project };
  } catch (error) {
    await removeWorktree(deps, { directory, project }).catch(() => {});
    throw error;
  }
}

async function createSession(
  api: OpencodeApi,
  directory: string,
  { title, agent, model, permissions }: SessionInput,
): Promise<string> {
  await checkNames(api, directory, { agent, model });
  const request = {
    location: { directory },
    title,
    agent,
    model: model ? parseModel(model) : undefined,
    permissions,
  };
  return (await api.callOnce((sdk, options) => sdk.session.create(request, options))).id;
}

/**
 * Removes the worktree and branch of a session, with everything in it that was not pushed.
 * The session stays, so that its conversation can still be read.
 */
export async function removeWorktree(
  deps: OpencodeDeps,
  session: Pick<CodeSession, 'directory' | 'branch' | 'project'>,
  signal?: AbortSignal,
): Promise<void> {
  const { directory, branch, project } = session;
  if (directory === project.directory) throw badRequest('The session has no worktree');
  const api = connect(deps, signal);
  const parent = directory.slice(0, directory.lastIndexOf('/'));
  if (parent.startsWith(`${await getRoot(api, deps)}/.worktrees/`)) {
    await git(api, project.directory, 'worktree', 'remove', '--force', directory);
    // Fails if there is anything else in it.
    await runCommand(api, { command: ['rmdir', parent] });
  } else {
    const location = await getLocation(api, project.directory);
    await removeNative(api, location.project.id, directory);
  }
  if (branch) await git(api, project.directory, 'branch', '--quiet', '-D', branch);
}

export interface StopSessionInput {
  sessionID: string;
  signal?: AbortSignal | undefined;
}

/** Stops what a session and its subagents are doing, if anything. */
export const stopSession = (deps: OpencodeDeps, { sessionID, signal }: StopSessionInput): Promise<void> =>
  stop(connect(deps, signal), sessionID);
