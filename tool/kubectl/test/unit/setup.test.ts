import { asSchema } from 'ai';
import { describe, expect, it } from 'vitest';
import { KubectlMode, setupKubectlTools } from '../../src/index.js';
import { connect } from '../helpers.js';

const client = connect('http://127.0.0.1:1', 'token');
const namesFor = (mode?: KubectlMode, advanced?: boolean) =>
  Object.keys(setupKubectlTools({ client, mode, advanced })).sort();

const SIMPLE = {
  read_only: ['describe', 'events', 'get', 'logs', 'rollout_status', 'top'],
  operate: ['rollout_restart', 'rollout_undo', 'scale'],
  create: ['apply', 'create', 'set_image'],
  destructive: ['delete'],
};
const ADVANCED = {
  read_only: ['api_resources', 'auth_can_i', 'auth_whoami', 'explain', 'rollout_history', 'version', 'wait'],
  operate: ['cordon', 'rollout_pause', 'rollout_resume', 'uncordon'],
  create: [
    'annotate',
    'autoscale',
    'certificate',
    'create_job',
    'diff',
    'expose',
    'label',
    'patch',
    'replace',
    'run',
    'set_env',
    'set_resources',
    'taint',
  ],
  destructive: ['delete_collection', 'drain'],
};
const MODES = Object.values(KubectlMode);

/** Spelled out rather than derived, so that granting a mode more tools is a visible change. */
function expected(mode: KubectlMode, advanced: boolean) {
  const included = MODES.slice(0, MODES.indexOf(mode) + 1);
  return included
    .flatMap((each) => [...SIMPLE[each], ...(advanced ? ADVANCED[each] : [])])
    .map((name) => `kubectl_${name}`)
    .sort();
}

describe('setupKubectlTools', () => {
  it.each(MODES)('offers the right tools in %s mode', (mode) => {
    expect(namesFor(mode)).toEqual(expected(mode, false));
    expect(namesFor(mode, true)).toEqual(expected(mode, true));
  });

  it('defaults to simple, read-only tools', () => {
    expect(namesFor()).toEqual(expected('read_only', false));
  });

  it('rejects an unknown mode instead of guessing', () => {
    expect(() => setupKubectlTools({ client, mode: 'admin' as KubectlMode })).toThrow('Invalid mode "admin"');
  });

  it('rejects something that is not an initialized client', () => {
    expect(() => setupKubectlTools({ client: {} as never })).toThrow('makeApiClient');
  });

  it('gives every tool a schema that model providers accept', async () => {
    const tools = setupKubectlTools({ client, mode: 'destructive', advanced: true });
    for (const tool of Object.values(tools)) {
      expect(tool.description).toBeTruthy();
      expect(await asSchema(tool.inputSchema).jsonSchema).toMatchObject({ type: 'object' });
    }
  });
});
