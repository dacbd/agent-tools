import { getLocation } from '@agent-tools/opencode/api';
import { type Checkout, ensureCheckout } from './checkout.js';
import { connect, type OpencodeDeps } from './deps.js';

export interface EnsureProjectInput {
  /** As `owner/name`. */
  repo: string;
  signal?: AbortSignal | undefined;
}

export interface CodeProject extends Checkout {
  /** ID of the project in opencode. Several clones of a repository share one. */
  projectID: string;
}

/**
 * Returns the project of a repository on the opencode server, and clones the
 * repository first if it is not there yet. An existing clone is used as it is:
 * it is not updated, and may have another branch checked out or uncommitted changes.
 */
export async function ensureProject(
  deps: OpencodeDeps,
  { repo, signal }: EnsureProjectInput,
): Promise<CodeProject> {
  const api = connect(deps, signal);
  const checkout = await ensureCheckout(api, deps, repo);
  const { project } = await getLocation(api, checkout.directory);
  return { ...checkout, projectID: project.id };
}
