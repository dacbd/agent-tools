import { createWorktree, OpencodeApi } from '@agent-tools/opencode/api';
import type { OpencodeDeps } from './deps.js';
import { type CodeProject, type EnsureProjectInput, ensureProject } from './project.js';

export interface CreateCodeSessionInput extends EnsureProjectInput {
  /**
   * Work in a new Git worktree with this name, on a branch of its own that starts at the last commit
   * of the clone. Without it, the session shares the files of the clone with whoever else uses it.
   */
  worktree?: string | undefined;
  /** Title of the session. Generated from the first prompt if left out. */
  title?: string | undefined;
}

export interface CodeSession {
  sessionID: string;
  /** Where the session works: the worktree if there is one, or else the project. */
  directory: string;
  /** Branch of the worktree. */
  branch?: string;
  project: CodeProject;
}

/**
 * Creates a session for a repository that is ready for its first prompt,
 * whether the opencode server already has the repository or not.
 */
export async function createCodeSession(
  deps: OpencodeDeps,
  { worktree: name, title, ...input }: CreateCodeSessionInput,
): Promise<CodeSession> {
  const project = await ensureProject(deps, input);
  const api = new OpencodeApi(deps.client, input.signal);
  const worktree = name ? await createWorktree(api, project.directory, name) : undefined;
  const directory = worktree?.directory ?? project.directory;
  const session = await api.call((sdk, options) => sdk.session.create({ directory, title }, options));
  return {
    sessionID: session.id,
    directory: session.directory,
    ...(worktree?.branch && { branch: worktree.branch }),
    project,
  };
}
