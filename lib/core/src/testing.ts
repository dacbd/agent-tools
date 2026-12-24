import type { Tool } from 'ai';
import type { ToolResult } from './result.js';

/** Calls tools the way the AI SDK does: validate the input, then execute. */
export function toolCaller<NAME extends string>(tools: Partial<Record<NAME, Tool>>) {
  async function call(
    name: NAME,
    input: Record<string, unknown> = {},
    abortSignal?: AbortSignal,
    // biome-ignore lint/suspicious/noExplicitAny: each tool returns a different shape
  ): Promise<ToolResult<any>> {
    const tool = tools[name];
    if (!tool?.execute) throw new Error(`${name} is not available`);
    const parsed = (tool.inputSchema as unknown as { parse(value: unknown): unknown }).parse(input);
    return tool.execute(parsed as never, {
      toolCallId: 'test',
      messages: [],
      abortSignal,
      context: undefined as never,
    });
  }

  return {
    call,
    /** Calls a tool that should succeed, and returns its data. */
    async ok(name: NAME, input?: Record<string, unknown>) {
      const result = await call(name, input);
      if (!result.ok) throw new Error(`${name} failed: ${JSON.stringify(result.error)}`);
      return result.data;
    },
    /** Calls a tool that should fail, and returns its error. */
    async fail(name: NAME, input?: Record<string, unknown>) {
      const result = await call(name, input);
      if (result.ok) throw new Error(`${name} succeeded: ${JSON.stringify(result.data)}`);
      return result.error;
    },
  };
}
