import { buildTools, ToolMode } from '@agent-tools/core';
import type { Tool } from 'ai';
import { ArgocdClient } from './client.js';
import { type ArgocdToolName, definitions } from './tools/index.js';

export {
  type ToolErrorDetails as ArgocdErrorDetails,
  ToolMode as ArgocdMode,
  type ToolResult as ArgocdResult,
} from '@agent-tools/core';
export type { ArgocdToolName } from './tools/index.js';

export interface ArgocdToolsConfig {
  /** Address of the Argo CD server, such as `https://argocd.example.com`. */
  url: string;
  /** An API token of an Argo CD account or project role. */
  token: string;
  /** Used for every request instead of the global `fetch`, for example to trust a private CA. */
  fetch?: typeof globalThis.fetch;
  /** How much the agent may change. Defaults to `read_only`. */
  mode?: ToolMode;
  /** Offer nearly all of the argocd CLI instead of the everyday commands. Defaults to `false`. */
  advanced?: boolean;
}

/** The tools an agent was given. Which ones are present depends on the configuration. */
export type ArgocdTools = Partial<Record<ArgocdToolName, Tool>>;

/** Creates the Argo CD tools for an AI SDK agent. */
export function setupArgocdTools({
  url,
  token,
  fetch = globalThis.fetch,
  mode = ToolMode.ReadOnly,
  advanced = false,
}: ArgocdToolsConfig): ArgocdTools {
  if (!token) throw new TypeError('token must be an Argo CD API token');
  const client = new ArgocdClient({ url: serverUrl(url), token, fetch });
  return buildTools(definitions, client, { mode, advanced });
}

function serverUrl(url: string): string {
  if (!/^https?:\/\//.test(url) || !URL.canParse(url)) {
    throw new TypeError(`url must be the full address of an Argo CD server, not "${url}"`);
  }
  // Argo CD can be served from a path, which is kept.
  const { origin, pathname } = new URL(url);
  return origin + pathname.replace(/\/+$/, '');
}
