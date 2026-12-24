import { ToolLoopAgent } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { expect, inject, it } from 'vitest';
import { setupKubectlTools } from '../../src/index.js';
import { connect } from '../helpers.js';

it('works in an AI SDK agent', async () => {
  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  };
  const input = JSON.stringify({ resource: 'namespaces' });
  const model = new MockLanguageModelV4({
    doGenerate: [
      {
        content: [{ type: 'tool-call', toolCallId: '1', toolName: 'kubectl_get', input }],
        finishReason: { unified: 'tool-calls', raw: undefined },
        usage,
        warnings: [],
      },
      {
        content: [{ type: 'text', text: 'done' }],
        finishReason: { unified: 'stop', raw: undefined },
        usage,
        warnings: [],
      },
    ],
  });
  const agent = new ToolLoopAgent({
    model,
    tools: setupKubectlTools({ client: connect(inject('server'), inject('token')) }),
  });

  const { steps, text } = await agent.generate({ prompt: 'Which namespaces are there?' });

  expect(text).toBe('done');
  expect(steps[0]?.toolResults[0]?.output).toMatchObject({
    ok: true,
    data: { items: expect.arrayContaining([expect.objectContaining({ name: 'default', status: 'Active' })]) },
  });
  // The model is given the result as JSON.
  const [, , toolMessage] = model.doGenerateCalls[1]?.prompt.slice(-3) ?? [];
  expect(toolMessage).toMatchObject({ role: 'tool', content: [{ output: { type: 'json' } }] });
});
