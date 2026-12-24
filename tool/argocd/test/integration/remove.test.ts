import { describe, expect, it } from 'vitest';
import { application, configMap, connect } from './argocd.js';

const { ok, fail } = connect();

describe('pruning', () => {
  const name = 'prune';

  it('only deletes resources when asked to', async () => {
    await ok('argocd_app_create', application(name));
    await ok('argocd_app_sync', { name });
    await ok('argocd_app_set', { name, path: 'other' });

    const { results } = await ok('argocd_app_sync', { name });
    expect(results).toContainEqual(expect.objectContaining({ name: 'web', status: 'PruneSkipped' }));
    expect(await configMap(name, 'other')).toBeDefined();
    expect(await configMap(name, 'web')).toBeDefined();
    const { resources } = await ok('argocd_app_diff', { name });
    expect(resources).toContainEqual({ kind: 'ConfigMap', namespace: name, name: 'web', change: 'prune' });
    expect(await ok('argocd_app_get', { name })).toMatchObject({
      resourcesNeedingAttention: expect.arrayContaining([
        expect.objectContaining({ name: 'web', requiresPruning: true }),
      ]),
    });

    const dryRun = await ok('argocd_app_prune', { name, dryRun: true });
    expect(dryRun).toMatchObject({ succeeded: true, operation: { dryRun: true, prune: true } });
    expect(await configMap(name, 'web')).toBeDefined();

    await ok('argocd_app_prune', { name });
    expect(await configMap(name, 'web')).toBeUndefined();
    expect(await configMap(name, 'other')).toBeDefined();
  });
});

describe('deleting applications', () => {
  it('deletes what they deployed', async () => {
    const name = 'cascade';
    await ok('argocd_app_create', application(name));
    await ok('argocd_app_sync', { name });
    expect(await ok('argocd_app_delete', { name, propagationPolicy: 'background' })).toEqual({
      action: 'deleted',
      name,
      deployedResources: 'deleted with it',
    });
    expect(await configMap(name, 'web')).toBeUndefined();
    expect(await fail('argocd_app_get', { name })).toMatchObject({
      code: 403,
      reason: 'PermissionDenied',
      hint: expect.stringContaining('does not exist'),
    });
  });

  it('says so when that takes longer', async () => {
    const name = 'slow';
    await ok('argocd_app_create', application(name));
    await ok('argocd_app_sync', { name });
    // The test cluster has no controller that would complete this.
    expect(await ok('argocd_app_delete', { name, timeoutSeconds: 1 })).toMatchObject({
      action: 'terminating',
      hint: expect.any(String),
    });
    expect(await ok('argocd_app_get', { name })).toHaveProperty('deletingSince');
  });

  it('can leave it in the cluster', async () => {
    const name = 'keep';
    await ok('argocd_app_create', application(name));
    await ok('argocd_app_sync', { name });
    const result = await ok('argocd_app_delete', { name, cascade: false });
    expect(result).toEqual({ action: 'deleted', name, deployedResources: 'kept' });
    expect(await configMap(name, 'web')).toBeDefined();
  });
});

it('recreates resources that cannot be updated', async () => {
  const name = 'force';
  await ok('argocd_app_create', application(name));
  await ok('argocd_app_sync', { name });
  const { metadata } = await configMap(name, 'web');
  await ok('argocd_app_patch_resource', {
    name,
    resource: { kind: 'ConfigMap', name: 'web' },
    patch: { immutable: true, data: { version: 'stuck' } },
  });
  expect(await ok('argocd_app_sync', { name })).toMatchObject({ succeeded: false });

  expect((await fail('argocd_app_sync_force', { name })).message).toBe('Set force, replace or both');
  const forced = await ok('argocd_app_sync_force', { name, force: true, replace: true });
  expect(forced).toMatchObject({ succeeded: true });
  const recreated = await configMap(name, 'web');
  expect(recreated.data).toEqual({ version: '2' });
  expect(recreated.metadata.uid).not.toBe(metadata.uid);
});
