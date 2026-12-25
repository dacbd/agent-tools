import { buildTools, ToolMode } from '@agent-tools/core';
import type { OpencodeClient } from '@opencode-ai/sdk/v2/client';
import type { Tool } from 'ai';
import { OpencodeApi } from './client.js';
import { definitions, type OpencodeToolName } from './tools/index.js';

export {
  type ToolErrorDetails as OpencodeErrorDetails,
  ToolMode as OpencodeMode,
  type ToolResult as OpencodeResult,
} from '@agent-tools/core';
export type { OpencodeToolName } from './tools/index.js';

export interface OpencodeToolsConfig {
  /** An initialized client, from `createOpencodeClient` in `@opencode-ai/sdk/v2/client`. */
  client: OpencodeClient;
  /** How much the agent may do. Defaults to `read_only`. */
  mode?: ToolMode;
  /** Offer more than the everyday tools. Defaults to `false`. */
  advanced?: boolean;
}

/** The tools an agent was given. Which ones are present depends on the configuration. */
export type OpencodeTools = Partial<Record<OpencodeToolName, Tool>>;

/** Creates the opencode tools for an AI SDK agent. */
export function setupOpencodeTools({
  client,
  mode = ToolMode.ReadOnly,
  advanced = false,
}: OpencodeToolsConfig): OpencodeTools {
  // The client in the main entry point of the SDK has the same name, but takes other parameters.
  if (typeof client?.question?.list !== 'function') {
    throw new TypeError(
      'client must be an OpencodeClient. Create one with createOpencodeClient from "@opencode-ai/sdk/v2/client"',
    );
  }
  return buildTools(definitions, new OpencodeApi(client), { mode, advanced });
}
