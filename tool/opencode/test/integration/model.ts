import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * A stand-in for a model provider, so that no tokens are spent and every run
 * goes the same way. A prompt says what the coding agent should do, one step
 * per line, each a JSON value: a string is said, `{ "tool": name, … }` is
 * called with the rest as its input, `{ "fail": message }` is a provider error,
 * with a `status` of 503 one that is worth a retry, and `{ "hang": true }`
 * never finishes.
 */
export type Step =
  string | ({ tool: string } & Record<string, unknown>) | { fail: string; status?: number } | { hang: true };

export const script = (...steps: Step[]) => steps.map((step) => JSON.stringify(step)).join('\n');

interface Message {
  role: string;
  content?: string | { type: string; text?: string }[];
}

export async function startModel() {
  const server = createServer(async (request, response) => {
    const chunks = await request.toArray();
    const body = JSON.parse(Buffer.concat(chunks).toString());
    await respond(response, body.messages, body.tools !== undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    stop() {
      server.closeAllConnections();
      server.close();
    },
  };
}

async function respond(response: ServerResponse, messages: Message[], hasTools: boolean) {
  const last = messages.findLastIndex(({ role }) => role === 'user');
  // opencode asks for a title and for summaries without offering tools.
  const steps: Step[] = hasTools ? parse(messages[last]) : ['A generated title'];
  const done = messages.slice(last + 1).filter(({ role }) => role === 'assistant').length;
  const step = steps[done] ?? 'Done.';
  // Such as when a subagent reports back. A real model does not answer at once either.
  if (steps.length === 0) await sleep(500);

  if (typeof step === 'object' && 'fail' in step) {
    response.writeHead(Number(step.status ?? 400), { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: { message: step.fail, type: 'invalid_request_error' } }));
    return;
  }
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  if (typeof step === 'object' && 'hang' in step) {
    response.flushHeaders();
    return;
  }
  if (typeof step === 'string') {
    send(response, { role: 'assistant', content: step }, null);
    send(response, {}, 'stop');
  } else {
    const { tool, ...input } = step;
    const call = { name: tool, arguments: JSON.stringify(input) };
    send(
      response,
      { role: 'assistant', tool_calls: [{ index: 0, id: `call_${done}`, type: 'function', function: call }] },
      null,
    );
    send(response, {}, 'tool_calls');
  }
  response.end('data: [DONE]\n\n');
}

function send(response: ServerResponse, delta: object, finishReason: string | null) {
  const chunk = {
    id: 'chatcmpl-1',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'scripted',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(finishReason && { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }),
  };
  response.write(`data: ${JSON.stringify(chunk)}\n\n`);
}

function parse(message: Message | undefined): Step[] {
  const content = message?.content ?? '';
  const text = typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('\n');
  return text.split('\n').flatMap((line) => {
    try {
      return [JSON.parse(line) as Step];
    } catch {
      return [];
    }
  });
}
