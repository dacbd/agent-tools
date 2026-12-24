import { buildTools, ToolMode } from '@agent-tools/core';
import type { KubernetesObjectApi } from '@kubernetes/client-node';
import type { Tool } from 'ai';
import { KubeClient } from './client.js';
import { definitions, type KubectlToolName } from './tools/index.js';

export {
  type ToolErrorDetails as KubectlErrorDetails,
  ToolMode as KubectlMode,
  type ToolResult as KubectlResult,
} from '@agent-tools/core';
export type { KubectlToolName } from './tools/index.js';

export interface KubectlToolsConfig {
  /** An initialized client, from `KubernetesObjectApi.makeApiClient(kubeConfig)`. */
  client: KubernetesObjectApi;
  /** How much the agent may change. Defaults to `read_only`. */
  mode?: ToolMode;
  /** Offer nearly all of kubectl instead of the everyday commands. Defaults to `false`. */
  advanced?: boolean;
}

/** The tools an agent was given. Which ones are present depends on the configuration. */
export type KubectlTools = Partial<Record<KubectlToolName, Tool>>;

/** Creates the kubectl tools for an AI SDK agent. */
export function setupKubectlTools({
  client,
  mode = ToolMode.ReadOnly,
  advanced = false,
}: KubectlToolsConfig): KubectlTools {
  if (!client?.['configuration']?.httpApi) {
    throw new TypeError(
      'client must be a KubernetesObjectApi. Create one with KubernetesObjectApi.makeApiClient(kubeConfig)',
    );
  }
  return buildTools(definitions, new KubeClient(client), { mode, advanced });
}
