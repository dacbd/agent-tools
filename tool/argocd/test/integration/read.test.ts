import { beforeAll, describe, expect, inject, it } from 'vitest';
import { application, connect } from './argocd.js';

const { ok, fail } = connect({ mode: 'read_only' });

beforeAll(async () => {
  const admin = connect();
  await admin.ok('argocd_app_create', { ...application('read-one'), labels: { suite: 'read' } });
  await admin.ok('argocd_app_create', { ...application('read-two', 'other'), labels: { suite: 'read' } });
  await admin.ok('argocd_app_sync', { name: 'read-one' });
});

describe('argocd_app_list', () => {
  const names = async (input: object) =>
    (await ok('argocd_app_list', { labelSelector: 'suite=read', ...input })).applications.map(
      ({ name }: { name: string }) => name,
    );

  it('summarizes applications', async () => {
    const { applications } = await ok('argocd_app_list', { search: 'READ-ONE' });
    expect(applications).toEqual([
      {
        name: 'read-one',
        namespace: 'argocd',
        project: 'default',
        sync: 'Synced',
        health: 'Healthy',
        lastOperation: 'Succeeded',
        destination: { server: 'https://kubernetes.default.svc', namespace: 'read-one' },
        sources: [{ repoURL: inject('repository'), path: 'web', targetRevision: 'main' }],
      },
    ]);
  });

  it('filters', async () => {
    expect(await names({})).toEqual(['read-one', 'read-two']);
    expect(await names({ sync: 'Synced' })).toEqual(['read-one']);
    expect(await names({ health: 'Healthy', search: 'one' })).toEqual(['read-one']);
    expect(await names({ project: 'other' })).toEqual([]);
    expect(await names({ repoURL: 'https://example.com/other' })).toEqual([]);
    expect(await ok('argocd_app_list', { labelSelector: 'suite=read', limit: 1 })).toMatchObject({
      count: 2,
      omitted: 1,
    });
  });
});

it('shows manifests without secrets', async () => {
  const { manifests } = await ok('argocd_app_manifests', { name: 'read-one', revision: 'v1' });
  expect(manifests).toMatchObject([
    { kind: 'ConfigMap', data: { version: '1' } },
    { kind: 'Secret', data: { password: '++++++++' } },
  ]);
  const secret = { name: 'read-one', resource: { kind: 'secret', name: 'login' } };
  const live = await ok('argocd_app_get_resource', secret);
  expect(live.data).toEqual({ password: '++++++++' });
  expect(JSON.stringify(live)).not.toContain(Buffer.from('hunter2').toString('base64'));
});

it('shows the commit that was deployed', async () => {
  const { deployments } = await ok('argocd_app_history', { name: 'read-one' });
  const { revision } = deployments[0];
  expect(await ok('argocd_app_revision', { name: 'read-one', revision })).toMatchObject({
    author: 'Test Author <author@example.com>',
    message: 'Upgrade to version 2',
  });
});

it('describes the server and what it is connected to', async () => {
  expect((await ok('argocd_version')).argocd).toMatch(/^v3\./);
  expect(await ok('argocd_whoami')).toEqual({ loggedIn: true, username: 'admin', groups: [] });
  expect(await ok('argocd_app_sync_windows', { name: 'read-one' })).toMatchObject({ canSync: true });
  expect((await ok('argocd_proj_list')).projects).toContainEqual({
    name: 'default',
    sourceRepos: ['*'],
    destinations: [{ server: '*', namespace: '*' }],
  });
  expect((await ok('argocd_cluster_list')).clusters).toMatchObject([
    { name: 'in-cluster', server: 'https://kubernetes.default.svc' },
  ]);
  expect(await ok('argocd_repo_refs', { repoURL: inject('repository') })).toEqual({
    branches: ['main'],
    tags: ['v1'],
  });
});

it.each([
  { action: 'sync', resource: 'applications' },
  { action: 'rollback', resource: 'applications', object: 'default/read-one' },
  { action: 'get', resource: 'clusters', object: 'https://kubernetes.default.svc' },
])('checks access for %j', async (input) => {
  expect(await ok('argocd_can_i', input)).toEqual({ allowed: true });
});

it('reports a token that is not accepted', async () => {
  const stranger = connect({ token: 'wrong' });
  expect(await stranger.fail('argocd_app_list')).toMatchObject({ code: 401, reason: 'Unauthenticated' });
});

it('does not let a revision change the path', async () => {
  expect((await fail('argocd_app_revision', { name: 'read-one', revision: '../..' })).reason).toBe(
    'BadRequest',
  );
});
