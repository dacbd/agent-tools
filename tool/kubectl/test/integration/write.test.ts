import { beforeAll, describe, expect, it } from 'vitest';
import type { KubeObject } from '../../src/types.js';
import { pod, podTemplate, setupNamespace, workload } from './cluster.js';

let tools: Awaited<ReturnType<typeof setupNamespace>>;

beforeAll(async () => {
  tools = await setupNamespace('write');
  await tools.ok('kubectl_create', { manifest: workload('Deployment', 'web') });
});

const get = (resource: string, name: string): Promise<KubeObject> =>
  tools.ok('kubectl_get', { resource, name });
const configMap = (name: string, data: Record<string, string>) => ({
  apiVersion: 'v1',
  kind: 'ConfigMap',
  metadata: { name },
  data,
});

describe('manifests', () => {
  it('creates once', async () => {
    const manifest = configMap('once', { a: '1' });
    const dryRun = await tools.ok('kubectl_create', { manifest, dryRun: true });
    expect(dryRun).toMatchObject({ dryRun: true, object: { data: { a: '1' } } });
    expect(await tools.ok('kubectl_create', { manifest })).toMatchObject({ action: 'created', name: 'once' });
    expect(await tools.fail('kubectl_create', { manifest })).toMatchObject({ reason: 'AlreadyExists' });
  });

  it('rejects misspelled fields', async () => {
    const manifest = workload('Deployment', 'typo');
    const error = await tools.fail('kubectl_create', {
      manifest: { ...manifest, spec: { ...manifest.spec, replica: 3 } },
    });
    expect(error.message).toContain('unknown field "spec.replica"');
  });

  it('applies: creates, leaves alone, updates and removes fields', async () => {
    const apply = (data: Record<string, string>, dryRun?: boolean) =>
      tools.ok('kubectl_apply', { manifest: configMap('applied', data), dryRun });
    expect(await apply({ a: '1', b: '2' }, true)).toMatchObject({ action: 'created', dryRun: true });
    expect(await apply({ a: '1', b: '2' })).toMatchObject({ action: 'created' });
    expect(await apply({ a: '1', b: '2' })).toMatchObject({ action: 'unchanged' });
    expect(await apply({ a: '3' }, true)).toMatchObject({ action: 'configured' });
    expect((await get('configmap', 'applied')).data).toEqual({ a: '1', b: '2' });
    expect(await apply({ a: '3' })).toMatchObject({ action: 'configured' });
    expect((await get('configmap', 'applied')).data).toEqual({ a: '3' });
  });

  it('does not take over fields unless told to', async () => {
    await tools.ok('kubectl_create', { manifest: configMap('owned', { a: '1' }) });
    const manifest = configMap('owned', { a: '2' });
    expect(await tools.fail('kubectl_apply', { manifest })).toMatchObject({
      code: 409,
      hint: expect.stringContaining('force'),
    });
    await tools.ok('kubectl_apply', { manifest, force: true });
    expect((await get('configmap', 'owned')).data).toEqual({ a: '2' });
  });

  it('shows what applying would change', async () => {
    await tools.ok('kubectl_apply', { manifest: configMap('compared', { a: '1' }) });
    expect(await tools.ok('kubectl_diff', { manifest: configMap('compared', { a: '1' }) })).toEqual({
      exists: true,
      changed: false,
      changes: [],
    });
    expect(await tools.ok('kubectl_diff', { manifest: configMap('compared', { a: '2' }) })).toMatchObject({
      changes: [{ path: '/data/a', from: '1', to: '2' }],
    });
    expect(await tools.ok('kubectl_diff', { manifest: configMap('absent', {}) })).toMatchObject({
      exists: false,
    });
    expect(await tools.fail('kubectl_get', { resource: 'cm', name: 'absent' })).toMatchObject({ code: 404 });
  });

  it('replaces, and notices concurrent changes', async () => {
    await tools.ok('kubectl_create', { manifest: configMap('replaced', { a: '1', b: '2' }) });
    const stale = await get('configmap', 'replaced');
    await tools.ok('kubectl_replace', { manifest: configMap('replaced', { a: '9' }) });
    expect((await get('configmap', 'replaced')).data).toEqual({ a: '9' });
    expect(await tools.fail('kubectl_replace', { manifest: stale })).toMatchObject({ reason: 'Conflict' });
  });
});

describe('custom resources', () => {
  it('are found as soon as they are installed', async () => {
    const schema = {
      type: 'object',
      properties: { spec: { type: 'object', properties: { size: { type: 'integer' } } } },
    };
    await tools.fail('kubectl_get', { resource: 'widgets' });
    await tools.ok('kubectl_create', {
      manifest: {
        apiVersion: 'apiextensions.k8s.io/v1',
        kind: 'CustomResourceDefinition',
        metadata: { name: 'widgets.example.com' },
        spec: {
          group: 'example.com',
          scope: 'Namespaced',
          names: { plural: 'widgets', singular: 'widget', kind: 'Widget' },
          versions: [{ name: 'v1', served: true, storage: true, schema: { openAPIV3Schema: schema } }],
        },
      },
    });
    const crd = { resource: 'crd', name: 'widgets.example.com' };
    await tools.ok('kubectl_wait', { ...crd, for: 'condition', condition: 'Established' });

    const manifest = {
      apiVersion: 'example.com/v1',
      kind: 'Widget',
      metadata: { name: 'gear' },
      spec: { size: 1 },
    };
    // Serving a new type can lag slightly behind the Established condition.
    await expect
      .poll(async () => (await tools.call('kubectl_apply', { manifest })).ok, { timeout: 15_000 })
      .toBe(true);
    const patch = { resource: 'widget', name: 'gear', patch: { spec: { size: 2 } } };
    expect(await tools.fail('kubectl_patch', patch)).toMatchObject({
      hint: expect.stringContaining('merge'),
    });
    await tools.ok('kubectl_patch', { ...patch, type: 'merge' });
    expect((await get('widgets.example.com', 'gear')).spec.size).toBe(2);
  });
});

describe('changes to a workload', () => {
  const target = { resource: 'deployment', name: 'web' };
  const containers = async () => (await get('deployment', 'web')).spec.template.spec;

  it('sets images of containers and init containers', async () => {
    await tools.ok('kubectl_set_image', {
      ...target,
      images: [
        { container: 'web', image: 'web:2' },
        { container: 'migrate', image: 'migrate:2' },
      ],
    });
    const spec = await containers();
    expect(spec.containers.map(({ image }: KubeObject) => image)).toEqual(['web:2', 'proxy:1']);
    expect(spec.initContainers.map(({ image }: KubeObject) => image)).toEqual(['migrate:2']);
  });

  it('does not add a container by mistake', async () => {
    const images = [{ container: 'wbe', image: 'web:3' }];
    const error = await tools.fail('kubectl_set_image', { ...target, images });
    expect(error.hint).toBe('Its containers are: web, proxy, migrate');
  });

  it('sets and removes environment variables', async () => {
    await tools.ok('kubectl_patch', {
      ...target,
      patch: {
        spec: {
          template: {
            spec: {
              containers: [
                {
                  name: 'web',
                  env: [{ name: 'KEY', valueFrom: { secretKeyRef: { name: 's', key: 'k' } } }],
                },
              ],
            },
          },
        },
      },
    });
    const change = { set: { KEY: 'plain', NEW: 'yes' }, remove: ['LEVEL'] };
    await tools.ok('kubectl_set_env', { ...target, container: 'web', ...change });
    const { env } = (await containers()).containers[0];
    expect(env).toHaveLength(2);
    expect(env).toEqual(
      expect.arrayContaining([
        { name: 'KEY', value: 'plain' },
        { name: 'NEW', value: 'yes' },
      ]),
    );
  });

  it('sets resources', async () => {
    const limits = { memory: '256Mi' };
    await tools.ok('kubectl_set_resources', { ...target, container: 'web', limits });
    expect((await containers()).containers[0].resources).toEqual({ limits });
  });

  it('applies JSON patches', async () => {
    const patch = [{ op: 'replace', path: '/spec/replicas', value: 7 }];
    await tools.fail('kubectl_patch', { ...target, patch });
    await tools.ok('kubectl_patch', { ...target, type: 'json', patch });
    expect((await get('deployment', 'web')).spec.replicas).toBe(7);
  });

  it('labels, without overwriting by accident', async () => {
    expect(await tools.ok('kubectl_label', { ...target, set: { team: 'a' } })).toMatchObject({
      labels: { team: 'a' },
    });
    const change = { ...target, set: { team: 'b' } };
    expect((await tools.fail('kubectl_label', change)).hint).toContain('overwrite');
    await tools.ok('kubectl_label', { ...change, overwrite: true });
    expect(await tools.ok('kubectl_label', { ...target, remove: ['team'] })).toMatchObject({ labels: {} });
  });
});

describe('shortcuts', () => {
  it('runs a pod', async () => {
    await tools.ok('kubectl_run', {
      name: 'shell',
      image: 'busybox',
      command: ['sleep', '1'],
      env: { A: 'b' },
    });
    expect(await get('pod', 'shell')).toMatchObject({
      metadata: { labels: { run: 'shell' } },
      spec: { containers: [{ image: 'busybox', command: ['sleep', '1'], env: [{ name: 'A', value: 'b' }] }] },
    });
  });

  it('exposes and autoscales a workload', async () => {
    const target = { resource: 'deployment', name: 'web' };
    await tools.ok('kubectl_expose', { ...target, port: 80, targetPort: 'http' });
    expect((await get('service', 'web')).spec).toMatchObject({
      selector: { app: 'web' },
      ports: [{ port: 80, targetPort: 'http', protocol: 'TCP' }],
    });
    await tools.ok('kubectl_autoscale', { ...target, maxReplicas: 4 });
    expect((await get('hpa', 'web')).spec).toMatchObject({
      scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'web' },
      minReplicas: 1,
      maxReplicas: 4,
    });
  });

  it('runs a cron job now', async () => {
    const template = podTemplate('report:1');
    await tools.ok('kubectl_create', {
      manifest: {
        apiVersion: 'batch/v1',
        kind: 'CronJob',
        metadata: { name: 'report' },
        spec: {
          schedule: '0 0 * * *',
          jobTemplate: {
            spec: { template: { ...template, spec: { ...template.spec, restartPolicy: 'Never' } } },
          },
        },
      },
    });
    const images = [{ container: 'web', image: 'report:2' }];
    await tools.ok('kubectl_set_image', { resource: 'cronjob', name: 'report', images });
    await tools.ok('kubectl_create_job', { cronJob: 'report', name: 'report-now' });
    const job = await get('job', 'report-now');
    expect(job.spec.template.spec.containers[0].image).toBe('report:2');
    expect(job.metadata?.ownerReferences?.[0]).toMatchObject({ kind: 'CronJob', name: 'report' });
  });
});

describe('cluster administration', () => {
  it('cordons and taints nodes', async () => {
    await tools.ok('kubectl_create', {
      manifest: { apiVersion: 'v1', kind: 'Node', metadata: { name: 'tainted' } },
    });
    await tools.ok('kubectl_cordon', { node: 'tainted' });
    expect((await get('node', 'tainted')).spec.unschedulable).toBe(true);
    await tools.ok('kubectl_uncordon', { node: 'tainted' });
    expect((await get('node', 'tainted')).spec.unschedulable).toBeFalsy();

    const taint = { key: 'gpu', value: 'yes', effect: 'NoSchedule' };
    await tools.ok('kubectl_taint', { node: 'tainted', add: [taint] });
    const data = await tools.ok('kubectl_taint', {
      node: 'tainted',
      add: [
        { ...taint, value: 'no' },
        { key: 'x', effect: 'NoSchedule' },
      ],
    });
    expect(data.taints).toEqual(expect.arrayContaining([{ ...taint, value: 'no' }]));
    expect(data.taints.filter(({ key }: { key: string }) => key === 'gpu')).toHaveLength(1);
    const removed = await tools.ok('kubectl_taint', { node: 'tainted', remove: [{ key: 'gpu' }] });
    expect(removed.taints.some(({ key }: { key: string }) => key === 'gpu')).toBe(false);
  });
});

it('fails for a name that would point somewhere else', async () => {
  const manifest = pod('..');
  await tools.fail('kubectl_apply', { manifest });
  expect((await tools.fail('kubectl_delete', { resource: 'pod', name: '..' })).message).toContain(
    'Invalid name',
  );
  expect(await get('namespace', 'write')).toMatchObject({ status: { phase: 'Active' } });
});
