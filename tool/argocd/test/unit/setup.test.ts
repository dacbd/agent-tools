import { asSchema } from 'ai';
import { describe, expect, it } from 'vitest';
import { ArgocdMode, type ArgocdToolsConfig, setupArgocdTools } from '../../src/index.js';

const connection = { url: 'https://argocd.example.com', token: 'token' };
const namesFor = (config: Partial<ArgocdToolsConfig> = {}) =>
  Object.keys(setupArgocdTools({ ...connection, ...config })).sort();

const SIMPLE = {
  read_only: [
    'app_diff',
    'app_events',
    'app_get',
    'app_history',
    'app_list',
    'app_logs',
    'app_resources',
    'app_wait',
  ],
  operate: ['app_restart', 'app_rollback', 'app_sync'],
  create: ['app_create', 'app_set'],
  destructive: ['app_delete', 'app_prune'],
};
const ADVANCED = {
  read_only: [
    'app_actions',
    'app_get_resource',
    'app_manifests',
    'app_revision',
    'app_sync_windows',
    'appset_get',
    'appset_list',
    'can_i',
    'cluster_list',
    'proj_get',
    'proj_list',
    'repo_charts',
    'repo_list',
    'repo_refs',
    'version',
    'whoami',
  ],
  operate: ['app_refresh', 'app_run_action', 'app_terminate'],
  create: [
    'app_patch',
    'app_patch_resource',
    'appset_create',
    'appset_generate',
    'proj_create',
    'proj_update',
    'repo_add',
  ],
  destructive: ['app_delete_resource', 'app_sync_force', 'appset_delete', 'proj_delete', 'repo_delete'],
};
const MODES = Object.values(ArgocdMode);

/** Spelled out rather than derived, so that granting a mode more tools is a visible change. */
function expected(mode: ArgocdMode, advanced: boolean) {
  const included = MODES.slice(0, MODES.indexOf(mode) + 1);
  return included
    .flatMap((each) => [...SIMPLE[each], ...(advanced ? ADVANCED[each] : [])])
    .map((name) => `argocd_${name}`)
    .sort();
}

describe('setupArgocdTools', () => {
  it.each(MODES)('offers the right tools in %s mode', (mode) => {
    expect(namesFor({ mode })).toEqual(expected(mode, false));
    expect(namesFor({ mode, advanced: true })).toEqual(expected(mode, true));
  });

  it('defaults to simple, read-only tools', () => {
    expect(namesFor()).toEqual(expected('read_only', false));
  });

  it('rejects an unknown mode instead of guessing', () => {
    expect(() => namesFor({ mode: 'admin' as ArgocdMode })).toThrow('Invalid mode "admin"');
  });

  it.each(['argocd.example.com', '', 'ftp://argocd.example.com', 'https://'])('rejects the url %j', (url) => {
    expect(() => namesFor({ url })).toThrow('url must be');
  });

  it('rejects a missing token', () => {
    expect(() => namesFor({ token: '' })).toThrow('token must be');
  });

  it('gives every tool a schema that model providers accept', async () => {
    const tools = setupArgocdTools({ ...connection, mode: 'destructive', advanced: true });
    for (const tool of Object.values(tools)) {
      expect(tool.description).toBeTruthy();
      expect(await asSchema(tool.inputSchema).jsonSchema).toMatchObject({ type: 'object' });
    }
  });
});
