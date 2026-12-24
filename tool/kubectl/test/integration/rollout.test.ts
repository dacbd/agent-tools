import { beforeAll, describe, expect, it } from 'vitest';
import type { KubeObject } from '../../src/types.js';
import { podTemplate, setupNamespace, workload } from './cluster.js';

let tools: Awaited<ReturnType<typeof setupNamespace>>;

beforeAll(async () => {
  tools = await setupNamespace('rollout');
});

const get = (resource: string, name: string): Promise<KubeObject> =>
  tools.ok('kubectl_get', { resource, name });
const imageOf = ({ spec }: KubeObject) => spec.template.spec.containers[0].image;
const ownedBy = ({ apiVersion, kind, metadata }: KubeObject) => [
  { apiVersion, kind, name: metadata?.name, uid: metadata?.uid, controller: true },
];

/** Does the deployment controller's part, since the test cluster has none. */
async function recordReplicaSet(owner: KubeObject, revision: number, image: string) {
  const labels = { app: 'web', 'pod-template-hash': `hash${revision}` };
  await tools.ok('kubectl_create', {
    manifest: {
      apiVersion: 'apps/v1',
      kind: 'ReplicaSet',
      metadata: {
        name: `${owner.metadata?.name}-${revision}`,
        labels,
        annotations: { 'deployment.kubernetes.io/revision': String(revision) },
        ownerReferences: ownedBy(owner),
      },
      spec: { selector: { matchLabels: labels }, template: { ...podTemplate(image), metadata: { labels } } },
    },
  });
}

describe.each(['Deployment', 'StatefulSet', 'DaemonSet'] as const)('%s', (kind) => {
  const resource = kind.toLowerCase();

  it('restarts by changing only the pod template annotation', async () => {
    await tools.ok('kubectl_create', { manifest: workload(kind, 'restart') });
    const before = await get(resource, 'restart');
    const result = await tools.ok('kubectl_rollout_restart', { resource, name: 'restart' });
    expect(result).toMatchObject({ action: 'restarted', kind, name: 'restart', namespace: 'rollout' });

    const after = await get(resource, 'restart');
    const { annotations, ...metadata } = after.spec.template.metadata;
    expect(Object.keys(annotations)).toEqual(['kubectl.kubernetes.io/restartedAt']);
    after.spec.template.metadata = metadata;
    expect(after.spec).toEqual(before.spec);
  });

  it('is not done until a controller has seen the change', async () => {
    const status = await tools.ok('kubectl_rollout_status', { resource, name: 'restart' });
    expect(status).toEqual({ done: false, message: expect.stringContaining('observe') });
  });
});

describe('deployment history', () => {
  beforeAll(async () => {
    await tools.ok('kubectl_create', { manifest: workload('Deployment', 'web', 'web:3') });
    const owner = await get('deployment', 'web');
    for (const revision of [1, 2, 3]) await recordReplicaSet(owner, revision, `web:${revision}`);
    // Matches the same selector, but belongs to something else.
    await tools.ok('kubectl_create', { manifest: workload('Deployment', 'other') });
    await recordReplicaSet(await get('deployment', 'other'), 9, 'other:9');
  });

  const target = { resource: 'deployment', name: 'web' };

  it('lists its own revisions, newest first', async () => {
    const { revisions } = await tools.ok('kubectl_rollout_history', target);
    expect(revisions.map(({ revision, images }: KubeObject) => [revision, images[0]])).toEqual([
      [3, 'web:3'],
      [2, 'web:2'],
      [1, 'web:1'],
    ]);
  });

  it('rolls back to the previous or a given revision', async () => {
    const dryRun = await tools.ok('kubectl_rollout_undo', { ...target, dryRun: true });
    expect(imageOf(dryRun.object)).toBe('web:2');
    expect(imageOf(await get('deployment', 'web'))).toBe('web:3');

    expect(await tools.ok('kubectl_rollout_undo', target)).toMatchObject({ toRevision: 2 });
    const undone = await get('deployment', 'web');
    expect(imageOf(undone)).toBe('web:2');
    expect(undone.spec.template.metadata.labels).toEqual({ app: 'web' });

    await tools.ok('kubectl_rollout_undo', { ...target, toRevision: 1 });
    expect(imageOf(await get('deployment', 'web'))).toBe('web:1');
  });

  it('refuses revisions that make no sense', async () => {
    const missing = await tools.fail('kubectl_rollout_undo', { ...target, toRevision: 7 });
    expect(missing.hint).toBe('Existing revisions: 3, 2, 1');
    const current = await tools.fail('kubectl_rollout_undo', { ...target, toRevision: 3 });
    expect(current.message).toContain('already current');
  });

  it('does not restart or roll back while paused', async () => {
    await tools.ok('kubectl_rollout_pause', { name: 'web' });
    expect((await tools.fail('kubectl_rollout_restart', target)).message).toContain('paused');
    expect((await tools.fail('kubectl_rollout_undo', target)).message).toContain('paused');
    await tools.ok('kubectl_rollout_resume', { name: 'web' });
    await tools.ok('kubectl_rollout_restart', target);
  });
});

it('rolls back a statefulset from its controller revisions', async () => {
  await tools.ok('kubectl_create', { manifest: workload('StatefulSet', 'db', 'db:2') });
  const owner = await get('statefulset', 'db');
  for (const revision of [1, 2]) {
    await tools.ok('kubectl_create', {
      manifest: {
        apiVersion: 'apps/v1',
        kind: 'ControllerRevision',
        metadata: { name: `db-${revision}`, labels: { app: 'web' }, ownerReferences: ownedBy(owner) },
        revision,
        data: { spec: { template: { ...podTemplate(`db:${revision}`), $patch: 'replace' } } },
      },
    });
  }
  await tools.ok('kubectl_rollout_undo', { resource: 'statefulset', name: 'db' });
  const undone = await get('statefulset', 'db');
  expect(imageOf(undone)).toBe('db:1');
  expect(undone.spec.template.spec.containers).toHaveLength(2);
});

it('scales through the scale subresource', async () => {
  await tools.ok('kubectl_create', { manifest: workload('Deployment', 'scaled') });
  const input = { resource: 'deploy', name: 'scaled', replicas: 5 };
  expect(await tools.ok('kubectl_scale', { ...input, dryRun: true })).toMatchObject({ replicas: 5 });
  expect((await get('deploy', 'scaled')).spec.replicas).toBe(2);
  expect(await tools.ok('kubectl_scale', input)).toMatchObject({ previousReplicas: 2, replicas: 5 });
  expect((await get('deploy', 'scaled')).spec.replicas).toBe(5);
  expect(await tools.fail('kubectl_scale', { ...input, resource: 'configmap' })).toMatchObject({ code: 404 });
});
