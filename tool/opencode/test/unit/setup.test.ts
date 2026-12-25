import { createOpencodeClient as createOldClient } from '@opencode-ai/sdk/client';
import { createOpencodeClient } from '@opencode-ai/sdk/v2/client';
import { asSchema } from 'ai';
import { describe, expect, it } from 'vitest';
import { OpencodeMode, type OpencodeToolsConfig, setupOpencodeTools } from '../../src/index.js';

const client = createOpencodeClient({ baseUrl: 'http://opencode.example.com' });
const namesFor = (config: Partial<OpencodeToolsConfig> = {}) =>
  Object.keys(setupOpencodeTools({ client, ...config })).sort();

const SIMPLE = {
  read_only: [
    'project_list',
    'session_diff',
    'session_get',
    'session_list',
    'session_messages',
    'session_wait',
  ],
  operate: ['session_abort'],
  create: ['permission_reject', 'question_answer', 'session_prompt', 'session_start'],
  destructive: ['permission_approve', 'session_delete'],
};
const ADVANCED = {
  read_only: ['agent_list', 'command_list', 'model_list', 'project_diff'],
  operate: [],
  create: [],
  destructive: ['session_revert', 'session_unrevert', 'worktree_remove'],
};
const MODES = Object.values(OpencodeMode);

/** Spelled out rather than derived, so that granting a mode more tools is a visible change. */
function expected(mode: OpencodeMode, advanced: boolean) {
  const included = MODES.slice(0, MODES.indexOf(mode) + 1);
  return included
    .flatMap((each) => [...SIMPLE[each], ...(advanced ? ADVANCED[each] : [])])
    .map((name) => `opencode_${name}`)
    .sort();
}

describe('setupOpencodeTools', () => {
  it.each(MODES)('offers the right tools in %s mode', (mode) => {
    expect(namesFor({ mode })).toEqual(expected(mode, false));
    expect(namesFor({ mode, advanced: true })).toEqual(expected(mode, true));
  });

  it('defaults to simple, read-only tools', () => {
    expect(namesFor()).toEqual(expected('read_only', false));
  });

  it('rejects an unknown mode instead of guessing', () => {
    expect(() => namesFor({ mode: 'admin' as OpencodeMode })).toThrow('Invalid mode "admin"');
  });

  it.each([undefined, {}, createOldClient({ baseUrl: 'http://opencode.example.com' })])(
    'rejects a client that does not fit',
    (client) => {
      expect(() => setupOpencodeTools({ client: client as never })).toThrow(
        'client must be an OpencodeClient',
      );
    },
  );

  it('gives every tool a schema that model providers accept', async () => {
    const tools = setupOpencodeTools({ client, mode: 'destructive', advanced: true });
    for (const tool of Object.values(tools)) {
      expect(tool.description).toBeTruthy();
      expect(await asSchema(tool.inputSchema).jsonSchema).toMatchObject({ type: 'object' });
    }
  });
});
