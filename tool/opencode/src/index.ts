import { buildTools, ToolMode } from '@agent-tools/core';
import type { OpenCodeClient } from '@opencode/client';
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
  /** An initialized client, from `OpenCode.make` in `@opencode/client`. */
  client: OpenCodeClient;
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
  // The client of `@opencode-ai/sdk` is for servers before version 2.
  if (typeof client?.session?.form?.list !== 'function') {
    throw new TypeError(
      'client must be an OpenCodeClient. Create one with OpenCode.make from "@opencode/client"',
    );
  }
  return buildTools(definitions, new OpencodeApi(client), { mode, advanced });
}
