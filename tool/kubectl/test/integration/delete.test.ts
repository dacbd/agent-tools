import { beforeAll, describe, expect, it } from 'vitest';
import { KubeClient } from '../../src/client.js';
import type { KubeObject } from '../../src/types.js';
import { pod, setupNamespace, workload } from './cluster.js';

let tools: Awaited<ReturnType<typeof setupNamespace>>;

beforeAll(async () => {
  tools = await setupNamespace('delete');
});

const podNames = async (labelSelector?: string): Promise<string[]> => {
  const { items } = await tools.ok('kubectl_get', { resource: 'pods', labelSelector });
  return items.map(({ name }: { name: string }) => name);
};

describe('kubectl_delete', () => {
  it('deletes one object', async () => {
    await tools.ok('kubectl_create', { manifest: pod('one') });
    const input = { resource: 'pod', name: 'one', gracePeriodSeconds: 0 };
    expect(await tools.ok('kubectl_delete', { ...input, dryRun: true })).toMatchObject({ dryRun: true });
    expect(await podNames()).toContain('one');
    expect(await tools.ok('kubectl_delete', input)).toEqual({
      action: 'deleted',
      kind: 'Pod',
      name: 'one',
      namespace: 'delete',
    });
    expect(await podNames()).not.toContain('one');
  });

  it('says when finalizers hold the object back', async () => {
    const manifest = {
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: { name: 'held', finalizers: ['example.com/hold'] },
    };
    await tools.ok('kubectl_create', { manifest });
    expect(await tools.ok('kubectl_delete', { resource: 'cm', name: 'held' })).toMatchObject({
      action: 'terminating',
      finalizers: ['example.com/hold'],
    });
  });
});

describe('kubectl_delete_collection', () => {
  const input = { resource: 'pods', labelSelector: 'app=batch', gracePeriodSeconds: 0 };

  beforeAll(async () => {
    for (const name of ['b1', 'b2', 'b3']) {
      await tools.ok('kubectl_create', { manifest: pod(name, { metadata: { labels: { app: 'batch' } } }) });
    }
    await tools.ok('kubectl_create', { manifest: pod('keep') });
  });

  it('needs a selector and respects the maximum', async () => {
    expect((await tools.fail('kubectl_delete_collection', { resource: 'pods' })).message).toContain(
      'required',
    );
    await tools.fail('kubectl_delete_collection', { resource: 'pods', labelSelector: ' ' });
    await tools.fail('kubectl_delete_collection', { ...input, maxDeletions: 2 });
    await tools.ok('kubectl_delete_collection', { ...input, dryRun: true });
    expect(await podNames('app=batch')).toHaveLength(3);
  });

  it('deletes only what matches', async () => {
    const { deleted } = await tools.ok('kubectl_delete_collection', input);
    expect(deleted.map(({ name }: { name: string }) => name)).toEqual(['b1', 'b2', 'b3']);
    expect(await podNames()).toEqual(['keep']);
  });
});

describe('kubectl_drain', () => {
  let owner: object;

  beforeAll(async () => {
    await tools.ok('kubectl_create', { manifest: workload('Deployment', 'owner') });
    await tools.ok('kubectl_create', { manifest: workload('DaemonSet', 'agent') });
    owner = await reference('deployment', 'owner');
  });

  async function reference(resource: string, name: string) {
    const { apiVersion, kind, metadata }: KubeObject = await tools.ok('kubectl_get', { resource, name });
    return { apiVersion, kind, name, uid: metadata?.uid, controller: true };
  }

  async function node(name: string, pods: Record<string, { metadata?: object; spec?: object }>) {
    await tools.ok('kubectl_create', { manifest: { apiVersion: 'v1', kind: 'Node', metadata: { name } } });
    for (const [podName, { metadata, spec }] of Object.entries(pods)) {
      const manifest = pod(podName, { metadata, spec: { nodeName: name, ...spec } });
      await tools.ok('kubectl_create', { manifest });
    }
  }

  const isCordoned = async (name: string) =>
    !!(await tools.ok('kubectl_get', { resource: 'node', name })).spec.unschedulable;

  it('changes nothing when a pod needs an explicit option', async () => {
    await node('blocked', {
      managed: { metadata: { ownerReferences: [owner] } },
      bare: {},
      scratch: {
        metadata: { ownerReferences: [owner] },
        spec: { volumes: [{ name: 'tmp', emptyDir: {} }] },
      },
    });
    const { reason, message } = await tools.fail('kubectl_drain', { node: 'blocked' });
    expect(reason).toBe('DrainBlocked');
    expect(message).toContain('delete/bare has no controller (needs force)');
    expect(message).toContain('delete/scratch uses emptyDir (needs deleteEmptyDirData)');
    expect(message).not.toContain('managed');
    expect(await isCordoned('blocked')).toBe(false);
  });

  it('evicts pods but leaves daemon sets and static pods', async () => {
    await node('drained', {
      evict: { metadata: { ownerReferences: [owner] } },
      daemon: { metadata: { ownerReferences: [await reference('daemonset', 'agent')] } },
    });
    const input = { node: 'drained', gracePeriodSeconds: 0, timeoutSeconds: 10 };
    expect(await tools.ok('kubectl_drain', { ...input, dryRun: true })).toMatchObject({
      wouldEvict: ['delete/evict'],
    });
    expect(await isCordoned('drained')).toBe(false);

    expect(await tools.ok('kubectl_drain', input)).toEqual({
      node: 'drained',
      cordoned: true,
      drained: true,
      evicted: ['delete/evict'],
    });
    expect(await isCordoned('drained')).toBe(true);
    expect(await podNames()).toContain('daemon');
  });

  it('respects disruption budgets', async () => {
    const labels = { app: 'guarded' };
    await tools.ok('kubectl_create', {
      manifest: {
        apiVersion: 'policy/v1',
        kind: 'PodDisruptionBudget',
        metadata: { name: 'guard' },
        spec: { maxUnavailable: 0, selector: { matchLabels: labels } },
      },
    });
    await node('guarded', { guarded: { metadata: { labels, ownerReferences: [owner] } } });
    // The budget only covers pods that are running.
    const client = new KubeClient(tools.client);
    const status = { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] };
    await client.patch(
      await client.resolve('pods'),
      { name: 'guarded' },
      'merge',
      { status },
      {
        subresource: 'status',
      },
    );
    const data = await tools.ok('kubectl_drain', { node: 'guarded', timeoutSeconds: 0 });
    expect(data).toMatchObject({ drained: false, evicted: [] });
    expect(data.remaining).toEqual([
      { pod: 'delete/guarded', reason: expect.stringContaining('disruption') },
    ]);
  });
});
