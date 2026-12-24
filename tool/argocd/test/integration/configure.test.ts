import { describe, expect, inject, it } from 'vitest';
import { application, configMap, connect } from './argocd.js';

const { ok, fail } = connect();

describe('applications', () => {
  const name = 'settings';

  it('reports misspelled fields, which Argo CD ignores', async () => {
    const input = application(name);
    const spec = { ...input.spec, source: { ...input.spec.source, target_revision: 'main' } };
    expect(await ok('argocd_app_create', { name, spec })).toMatchObject({
      ignoredFields: ['/source/target_revision'],
    });
  });

  it('refuses to replace an application by accident', async () => {
    const changed = application(name, 'other');
    expect((await fail('argocd_app_create', changed)).message).toContain('existing application spec');
    expect(await ok('argocd_app_create', { ...changed, upsert: true })).toMatchObject({
      application: { source: { path: 'other' } },
    });
  });

  it('patches anything else', async () => {
    const merge = { name, patch: { metadata: { labels: { team: 'a' } } } };
    expect(await ok('argocd_app_patch', merge)).toMatchObject({
      action: 'updated',
      changes: [{ path: '/metadata/labels', to: { team: 'a' } }],
    });
    const patch = [{ op: 'replace', path: '/metadata/labels/team', value: 'b' }];
    expect(await ok('argocd_app_patch', { name, type: 'json', patch })).toMatchObject({
      changes: [{ path: '/metadata/labels/team', from: 'a', to: 'b' }],
    });
    expect((await fail('argocd_app_patch', { name, patch })).reason).toBe('BadRequest');
  });

  it('cannot start an operation with a patch, which would get around the mode', async () => {
    const patch = { operation: { sync: { prune: true } } };
    expect(await ok('argocd_app_patch', { name, patch })).toMatchObject({ action: 'unchanged' });
    expect(await ok('argocd_app_get', { name, output: 'full' })).not.toHaveProperty('operation');
  });
});

it('turns automated syncing on and off', async () => {
  const name = 'automated';
  await ok('argocd_app_create', application(name));
  await ok('argocd_app_set', { name, autoSync: { selfHeal: true } });
  expect(await ok('argocd_app_wait', { name })).toMatchObject({ met: true });
  expect(await configMap(name, 'web')).toBeDefined();
  expect(await ok('argocd_app_get', { name })).toMatchObject({
    autoSync: { prune: false, selfHeal: true },
    lastOperation: { initiatedBy: 'automated sync' },
  });
  expect(await fail('argocd_app_rollback', { name, id: 0 })).toMatchObject({
    reason: 'FailedPrecondition',
    hint: expect.stringContaining('turning off automated syncing'),
  });

  const off = await ok('argocd_app_set', { name, autoSync: false });
  expect(off.changes).toEqual([{ path: '/spec/syncPolicy/automated', from: { selfHeal: true } }]);
  const { spec } = await ok('argocd_app_get', { name, output: 'full' });
  expect(spec.syncPolicy).toEqual(application(name).spec.syncPolicy);
});

it('handles applications with several sources', async () => {
  const name = 'several';
  const source = (path: string) => ({ repoURL: inject('repository'), path, targetRevision: 'main' });
  const sources = [source('web'), source('other')];
  await ok('argocd_app_create', application(name, '', { source: undefined, sources }));

  expect((await fail('argocd_app_set', { name, revision: 'v1' })).hint).toContain('from 1 to 2');
  expect((await fail('argocd_app_sync', { name, revision: 'v1' })).hint).toContain('from 1 to 2');
  await ok('argocd_app_sync', { name, revision: 'v1', sourcePosition: 1 });
  expect((await configMap(name, 'web')).data).toEqual({ version: '1' });
  expect(await configMap(name, 'other')).toBeDefined();

  const { changes } = await ok('argocd_app_set', { name, revision: 'v1', sourcePosition: 2 });
  expect(changes).toEqual([{ path: '/spec/sources/1/targetRevision', from: 'main', to: 'v1' }]);
  const { deployments } = await ok('argocd_app_history', { name });
  expect(deployments[0].revisions).toHaveLength(2);
});

describe('projects', () => {
  const name = 'team';
  const destinations = [{ server: '*', namespace: 'team-*' }];

  it('creates, changes and deletes them', async () => {
    const roles = [{ name: 'ci', policies: [`p, proj:${name}:ci, applications, get, ${name}/*, allow`] }];
    const created = await ok('argocd_proj_create', {
      name,
      spec: { sourceRepos: ['*'], destinations, roles, sourceRepo: 'typo' },
    });
    expect(created).toMatchObject({ action: 'created', ignoredFields: ['/sourceRepo'] });

    // Someone issues a token for the role, which must survive the changes below.
    const response = await fetch(`${inject('url')}/api/v1/projects/${name}/roles/ci/token`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${inject('token')}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    const { token } = (await response.json()) as { token: string };
    const ci = connect({ token });
    expect(await ci.ok('argocd_app_list')).toMatchObject({ count: 0 });

    const updated = await ok('argocd_proj_update', {
      name,
      spec: { description: 'Team apps', roles: [{ ...roles[0], description: 'For CI' }] },
    });
    expect(updated.changes).toEqual([
      { path: '/roles/0/description', to: 'For CI' },
      { path: '/description', to: 'Team apps' },
    ]);
    const project = await ok('argocd_proj_get', { name });
    expect(project.spec).toMatchObject({ destinations, sourceRepos: ['*'] });
    expect(JSON.stringify(project)).not.toContain('jwtTokens');
    expect(await ci.ok('argocd_app_list')).toMatchObject({ count: 0 });

    const removed = await ok('argocd_proj_update', { name, spec: { description: null } });
    expect(removed.changes).toEqual([{ path: '/description', from: 'Team apps' }]);

    await ok('argocd_proj_delete', { name });
    expect(await fail('argocd_proj_get', { name })).toMatchObject({ code: 404, reason: 'NotFound' });
  });
});

describe('ApplicationSets', () => {
  const name = 'fleet';
  const { spec } = application('{{name}}');
  const template = { metadata: { name: '{{name}}' }, spec: { ...spec, project: 'default' } };
  const input = {
    name,
    spec: { generators: [{ list: { elements: [{ name: 'a' }, { name: 'b' }] } }], template },
  };

  it('previews, creates and deletes them', async () => {
    const { applications } = await ok('argocd_appset_generate', input);
    expect(applications.map(({ name }: { name: string }) => name)).toEqual(['a', 'b']);
    expect((await ok('argocd_appset_list')).applicationSets).toEqual([]);

    expect(await ok('argocd_appset_create', input)).toEqual({ action: 'created', name });
    expect(await ok('argocd_appset_list')).toMatchObject({
      applicationSets: [{ name, project: 'default', generators: ['list'] }],
    });
    expect((await ok('argocd_appset_get', { name })).spec.generators).toHaveLength(1);
    await ok('argocd_appset_delete', { name });
    expect((await ok('argocd_appset_list')).applicationSets).toEqual([]);
  });
});

it('connects and disconnects repositories', async () => {
  const repoURL = inject('repository');
  await ok('argocd_repo_add', { repoURL });
  expect((await ok('argocd_repo_list')).repositories).toEqual([
    { repoURL, type: 'git', connection: 'Successful' },
  ]);
  await ok('argocd_repo_delete', { repoURL });
  expect((await ok('argocd_repo_list')).repositories).toEqual([]);
});
