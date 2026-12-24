import { type Tool, tool } from 'ai';
import type { z } from 'zod';
import { assertToolMode, modeAllows, type ToolMode } from './mode.js';
import { type ToolResult, toErrorDetails } from './result.js';

/** A client whose requests can be tied to an agent run. */
export interface AbortableClient {
  withSignal(signal: AbortSignal | undefined): this;
}

export interface ToolContext<CLIENT> {
  client: CLIENT;
  /** Aborted when the agent run is cancelled. */
  signal: AbortSignal | undefined;
}

export interface ToolDefinition<CLIENT> {
  /** The lowest mode in which the tool is available. */
  mode: ToolMode;
  /** Whether the tool is only offered when `advanced` is set. */
  advanced: boolean;
  build(client: CLIENT): Tool;
}

/** Returns the `defineTool` function for tools that use a certain client. */
export function toolDefiner<CLIENT extends AbortableClient>() {
  return function defineTool<INPUT extends z.ZodObject>(definition: {
    mode: ToolMode;
    advanced?: boolean;
    description: string;
    input: INPUT;
    run(input: z.output<INPUT>, context: ToolContext<CLIENT>): Promise<unknown>;
  }): ToolDefinition<CLIENT> {
    return {
      mode: definition.mode,
      advanced: definition.advanced ?? false,
      build: (client) =>
        tool({
          description: definition.description,
          inputSchema: definition.input as z.ZodObject,
          execute: async (input, { abortSignal }): Promise<ToolResult> => {
            try {
              const context = { client: client.withSignal(abortSignal), signal: abortSignal };
              return { ok: true, data: await definition.run(input as z.output<INPUT>, context) };
            } catch (error) {
              // Cancelling the run is the caller's doing, not a result for the agent.
              abortSignal?.throwIfAborted();
              return { ok: false, error: toErrorDetails(error) };
            }
          },
        }),
    };
  };
}

/** Builds the tools that a mode allows. The others are not offered to the agent at all. */
export function buildTools<NAME extends string, CLIENT>(
  definitions: Record<NAME, ToolDefinition<CLIENT>>,
  client: CLIENT,
  { mode, advanced }: { mode: ToolMode; advanced: boolean },
): Partial<Record<NAME, Tool>> {
  assertToolMode(mode);
  const tools: Partial<Record<NAME, Tool>> = {};
  for (const name of Object.keys(definitions) as NAME[]) {
    const definition = definitions[name];
    if (modeAllows(mode, definition.mode) && (advanced || !definition.advanced)) {
      tools[name] = definition.build(client);
    }
  }
  return tools;
}
