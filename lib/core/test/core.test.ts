import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  buildTools,
  diffValues,
  pollUntil,
  segment,
  ToolError,
  ToolMode,
  toErrorDetails,
  toolDefiner,
} from '../src/index.js';

describe('diffValues', () => {
  it('reports additions, removals and changes by path', () => {
    const before = { a: 1, 'b/c': { d: [1, 2] }, gone: true };
    const after = { a: 2, 'b/c': { d: [1, 2, 3] }, added: null };
    expect(diffValues(before, after)).toEqual([
      { path: '/a', from: 1, to: 2 },
      { path: '/b~1c/d/2', to: 3 },
      { path: '/gone', from: true },
      { path: '/added', to: null },
    ]);
  });
});

describe('segment', () => {
  it.each(['', '.', '..', 'a/b', '../secrets', '%2e%2e'])('rejects %j as a name', (name) => {
    expect(() => segment('name', name)).toThrow('Invalid name');
  });

  it('encodes characters that are allowed in names but special in URLs', () => {
    expect(segment('name', 'system:node?x#y')).toBe('system%3Anode%3Fx%23y');
  });
});

const client = {
  withSignal() {
    return this;
  },
};
const defineTool = toolDefiner<typeof client>();
const define = (mode: ToolMode, advanced: boolean, run: () => Promise<unknown> = async () => 'done') =>
  defineTool({ mode, advanced, description: 'A tool', input: z.object({}), run });

describe('buildTools', () => {
  const definitions = {
    look: define('read_only', false),
    lookCloser: define('read_only', true),
    restart: define('operate', false),
    create: define('create', false),
    remove: define('destructive', false),
    removeAll: define('destructive', true),
  };
  const names = (mode: ToolMode, advanced: boolean) =>
    Object.keys(buildTools(definitions, client, { mode, advanced }));

  it('includes the tools of lower modes, and advanced ones only when asked', () => {
    expect(names('read_only', false)).toEqual(['look']);
    expect(names('read_only', true)).toEqual(['look', 'lookCloser']);
    expect(names('operate', false)).toEqual(['look', 'restart']);
    expect(names('create', false)).toEqual(['look', 'restart', 'create']);
    expect(names('destructive', false)).toEqual(['look', 'restart', 'create', 'remove']);
    expect(names('destructive', true)).toEqual(Object.keys(definitions));
  });

  it.each(['admin', '', undefined, null])('rejects the mode %j', (mode) => {
    expect(() => names(mode as ToolMode, false)).toThrow(/Invalid mode .* read_only, operate, create/);
  });
});

describe('defined tools', () => {
  const execute = (run: () => Promise<unknown>, abortSignal?: AbortSignal) => {
    const { tool } = buildTools({ tool: define('read_only', false, run) }, client, {
      mode: ToolMode.ReadOnly,
      advanced: false,
    });
    return tool?.execute?.({}, { toolCallId: '1', messages: [], abortSignal, context: undefined as never });
  };

  it('wrap results and errors', async () => {
    expect(await execute(async () => 'done')).toEqual({ ok: true, data: 'done' });
    const details = { code: 404, reason: 'NotFound', message: 'Not there' };
    expect(await execute(() => Promise.reject(new ToolError(details)))).toEqual({
      ok: false,
      error: details,
    });
  });

  it('throw when the run was cancelled', async () => {
    const signal = AbortSignal.abort(new Error('cancelled'));
    await expect(execute(() => Promise.reject(new Error('fetch failed')), signal)).rejects.toThrow(
      'cancelled',
    );
  });
});

it('describes unexpected errors with their cause', () => {
  const error = new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') });
  expect(toErrorDetails(error)).toEqual({
    reason: 'ClientError',
    message: 'fetch failed: connect ECONNREFUSED',
  });
});

describe('pollUntil', () => {
  it('checks once without a timeout', async () => {
    let checks = 0;
    const result = await pollUntil(0, undefined, async () => ({ done: false, checks: ++checks }));
    expect(result).toEqual({ done: false, checks: 1 });
  });

  it('stops as soon as it is done', async () => {
    let checks = 0;
    const result = await pollUntil(30, undefined, async () => ({ done: ++checks === 2, checks }));
    expect(result).toEqual({ done: true, checks: 2 });
  });
});
