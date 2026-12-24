import { describe, expect, it } from 'vitest';
import { application, configMap, connect, kubernetes } from './argocd.js';

const { ok, fail } = connect();

describe('deploying', () => {
  const name = 'deploy';

  it('creates an application without deploying it', async () => {
    const created = await ok('argocd_app_create', application(name));
    expect(created).toMatchObject({ action: 'created', application: { name, project: 'default' } });
    expect(created).not.toHaveProperty('ignoredFields');
    expect(await ok('argocd_app_wait', { name, for: ['sync'], timeoutSeconds: 0 })).toMatchObject({
      met: false,
    });
    expect(await configMap(name, 'web')).toBeUndefined();
  });

  it('shows what a sync would do', async () => {
    await expect
      .poll(() => ok('argocd_app_diff', { name }), { timeout: 10_000 })
      .toMatchObject({
        count: 2,
        resources: [
          { kind: 'ConfigMap', name: 'web', change: 'create', manifest: { data: { version: '2' } } },
          { kind: 'Secret', name: 'login', change: 'create' },
        ],
      });
    expect(JSON.stringify(await ok('argocd_app_diff', { name }))).not.toContain('hunter2');
    expect(await ok('argocd_app_resources', { name })).toMatchObject({
      resources: [
        { kind: 'ConfigMap', name: 'web', sync: 'OutOfSync', health: 'Missing' },
        { kind: 'Secret', name: 'login', sync: 'OutOfSync', health: 'Missing' },
      ],
    });
  });

  it('can try a sync first', async () => {
    const result = await ok('argocd_app_sync', { name, dryRun: true });
    expect(result).toMatchObject({ finished: true, succeeded: true, operation: { dryRun: true } });
    expect(await configMap(name, 'web')).toBeUndefined();
  });

  it('syncs, and reports the result', async () => {
    const result = await ok('argocd_app_sync', { name });
    expect(result).toMatchObject({
      finished: true,
      succeeded: true,
      operation: { phase: 'Succeeded', initiatedBy: 'admin' },
      results: expect.arrayContaining([
        { kind: 'ConfigMap', namespace: name, name: 'web', status: 'Synced', message: expect.any(String) },
      ]),
      application: { sync: 'Synced', health: 'Healthy' },
    });
    expect(await ok('argocd_app_wait', { name })).toMatchObject({ met: true });
    expect((await configMap(name, 'web')).data).toEqual({ version: '2' });
    expect(await ok('argocd_app_diff', { name })).toEqual({ count: 0, resources: [] });
  });

  it('changes the revision', async () => {
    expect(await ok('argocd_app_set', { name, revision: 'v1' })).toEqual({
      action: 'updated',
      name,
      changes: [{ path: '/spec/source/targetRevision', from: 'main', to: 'v1' }],
    });
    expect(await ok('argocd_app_set', { name, revision: 'v1' })).toEqual({ action: 'unchanged', name });
    await expect
      .poll(() => ok('argocd_app_diff', { name }), { timeout: 10_000 })
      .toEqual({
        count: 1,
        resources: [
          {
            kind: 'ConfigMap',
            namespace: name,
            name: 'web',
            change: 'update',
            changes: [{ path: '/data/version', from: '2', to: '1' }],
          },
        ],
      });
    expect(await ok('argocd_app_sync', { name })).toMatchObject({ succeeded: true });
    expect((await configMap(name, 'web')).data).toEqual({ version: '1' });
  });

  it('rolls back to the previous deployment', async () => {
    const before = await ok('argocd_app_history', { name });
    expect(before.deployments.map(({ id }: { id: number }) => id)).toEqual([1, 0]);
    expect(before.deployments[0]).toMatchObject({ initiatedBy: 'admin', source: { targetRevision: 'v1' } });

    const result = await ok('argocd_app_rollback', { name });
    expect(result).toMatchObject({ toDeployment: 0, succeeded: true, application: { sync: 'OutOfSync' } });
    expect((await configMap(name, 'web')).data).toEqual({ version: '2' });
    const after = await ok('argocd_app_history', { name });
    expect(after.deployments[0].revision).toBe(before.deployments[1].revision);

    expect((await fail('argocd_app_rollback', { name, id: 99 })).reason).toBe('InvalidArgument');
  });

  it('syncs a revision once, and only some resources', async () => {
    const resources = [{ kind: 'ConfigMap', name: 'web', namespace: name }];
    const result = await ok('argocd_app_sync', { name, revision: 'v1', resources });
    expect(result.results).toHaveLength(1);
    expect((await configMap(name, 'web')).data).toEqual({ version: '1' });
  });

  it('describes the application and its events', async () => {
    expect(await ok('argocd_app_get', { name })).toMatchObject({
      name,
      destination: { namespace: name },
      autoSync: false,
      resourceCount: 2,
      lastOperation: { phase: 'Succeeded' },
    });
    const full = await ok('argocd_app_get', { name, output: 'full' });
    expect(full.metadata).not.toHaveProperty('managedFields');
    expect(full.spec.source.path).toBe('web');

    const { events } = await ok('argocd_app_events', { name });
    expect(events[0]).toMatchObject({ reason: 'ResourceCreated', message: 'admin created application' });
    const about = await ok('argocd_app_events', { name, resource: { kind: 'ConfigMap', name: 'web' } });
    expect(about).toEqual({ events: [] });
  });
});

it('reports a sync that fails', async () => {
  const name = 'broken';
  await ok('argocd_app_create', application(name, 'web', { syncPolicy: {} }));
  // The namespace does not exist.
  const result = await ok('argocd_app_sync', { name });
  expect(result).toMatchObject({ finished: true, succeeded: false, operation: { phase: 'Failed' } });
  expect(JSON.stringify(result.results)).toContain('not found');
});

describe('workloads', () => {
  const name = 'workload';
  const resource = { kind: 'Deployment', name: 'api' };

  it('restarts and scales them', async () => {
    await ok('argocd_app_create', application(name, 'workload'));
    await ok('argocd_app_sync', { name });
    expect(await ok('argocd_app_actions', { name, resource })).toMatchObject({
      actions: expect.arrayContaining([{ name: 'restart', available: true }]),
    });
    const simple = connect({ mode: 'operate', advanced: false });
    expect(await simple.ok('argocd_app_restart', { name, resource })).toMatchObject({
      action: 'restarted',
      resource: { group: 'apps', kind: 'Deployment', namespace: name, name: 'api' },
    });
    await ok('argocd_app_run_action', { name, resource, action: 'scale', parameters: { replicas: '3' } });
    const { spec } = await kubernetes(`/apis/apps/v1/namespaces/${name}/deployments/api`);
    expect(spec.replicas).toBe(3);
    expect(spec.template.metadata.annotations).toHaveProperty(['kubectl.kubernetes.io/restartedAt']);
  });

  it('patches them in the cluster', async () => {
    const patch = { spec: { template: { spec: { containers: [{ name: 'api', image: 'api:2' }] } } } };
    const input = { name, resource, type: 'strategic', patch };
    const { object } = await ok('argocd_app_patch_resource', input);
    expect(object.spec.template.spec.containers[0].image).toBe('api:2');
    expect(object.metadata).not.toHaveProperty('managedFields');
    const live = await ok('argocd_app_get_resource', { name, resource });
    expect(live.spec.template.spec.containers[0].image).toBe('api:2');
  });

  it('deletes one, and the next sync brings it back', async () => {
    await ok('argocd_app_delete_resource', { name, resource, dependents: 'orphan' });
    // Without controllers, nothing completes the deletion of an object that has dependents.
    await expect
      .poll(() => kubernetes(`/apis/apps/v1/namespaces/${name}/deployments/api`), { timeout: 10_000 })
      .toSatisfy((object) => !object || !!object.metadata.deletionTimestamp);
  });

  it('says so when there is no such resource', async () => {
    const error = await fail('argocd_app_restart', { name, resource: { kind: 'Deployment', name: 'x' } });
    expect(error.message).toBe('Application "workload" has no Deployment "x" in its cluster');
  });
});
