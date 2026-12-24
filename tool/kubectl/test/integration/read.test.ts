import { beforeAll, describe, expect, it } from 'vitest';
import { pod, setupNamespace, workload } from './cluster.js';

type Tools = Awaited<ReturnType<typeof setupNamespace>>;
let tools: Tools;

const LAST_APPLIED = 'kubectl.kubernetes.io/last-applied-configuration';
const PASSWORD = Buffer.from('hunter2').toString('base64');

beforeAll(async () => {
  tools = await setupNamespace('read');
  for (const name of ['a', 'b', 'c']) {
    await tools.ok('kubectl_create', { manifest: pod(name, { metadata: { labels: { app: name } } }) });
  }
  await tools.ok('kubectl_create', { manifest: workload('Deployment', 'web') });
  await tools.ok('kubectl_create', {
    manifest: {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: { name: 'login', annotations: { [LAST_APPLIED]: `{"data":{"password":"${PASSWORD}"}}` } },
      data: { password: PASSWORD },
    },
  });
});

describe('kubectl_get', () => {
  it('summarizes lists with the columns kubectl prints', async () => {
    const data = await tools.ok('kubectl_get', { resource: 'po' });
    expect(data).toMatchObject({ resource: 'pods', count: 3 });
    expect(data.items[0]).toEqual({
      namespace: 'read',
      name: 'a',
      ready: '0/1',
      status: 'Pending',
      restarts: expect.anything(),
      age: expect.any(String),
    });
  });

  it('filters and pages', async () => {
    const filtered = await tools.ok('kubectl_get', { resource: 'pods', labelSelector: 'app in (a,b)' });
    expect(filtered.items.map(({ name }: { name: string }) => name)).toEqual(['a', 'b']);

    const first = await tools.ok('kubectl_get', { resource: 'pods', limit: 2 });
    expect(first).toMatchObject({ count: 2, remaining: 1 });
    const second = await tools.ok('kubectl_get', { resource: 'pods', limit: 2, continue: first.continue });
    expect(second.items.map(({ name }: { name: string }) => name)).toEqual(['c']);
    expect(second.continue).toBeUndefined();
  });

  it.each(['deployments', 'Deployment', 'deploy', 'deployment.apps', 'deployments.v1.apps'])(
    'understands the resource type %s',
    async (resource) => {
      const object = await tools.ok('kubectl_get', { resource, name: 'web' });
      expect(object).toMatchObject({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'web' } });
      expect(object.metadata.managedFields).toBeUndefined();
    },
  );

  it('reads names with uppercase letters', async () => {
    const role = {
      apiVersion: 'rbac.authorization.k8s.io/v1',
      kind: 'ClusterRole',
      metadata: { name: 'team:Read' },
      rules: [],
    };
    await tools.ok('kubectl_create', { manifest: role });
    const object = await tools.ok('kubectl_get', { resource: 'clusterrole', name: 'team:Read' });
    expect(object.metadata.name).toBe('team:Read');
  });

  it('explains unknown types and missing objects', async () => {
    expect(await tools.fail('kubectl_get', { resource: 'gizmos' })).toMatchObject({
      reason: 'UnknownResourceType',
    });
    expect(await tools.fail('kubectl_get', { resource: 'pods', name: 'nope' })).toEqual({
      code: 404,
      reason: 'NotFound',
      message: 'pods "nope" not found',
    });
  });
});

describe('secrets', () => {
  it('never shows values', async () => {
    const results = [
      await tools.ok('kubectl_get', { resource: 'secret', name: 'login' }),
      await tools.ok('kubectl_get', { resource: 'secrets', output: 'full' }),
      await tools.ok('kubectl_get', { resource: 'secrets', output: 'wide' }),
      await tools.ok('kubectl_describe', { resource: 'secret', name: 'login' }),
      await tools.ok('kubectl_label', { resource: 'secret', name: 'login', set: { a: 'b' }, dryRun: true }),
      await tools.ok('kubectl_annotate', { resource: 'secret', name: 'login', set: { a: 'b' } }),
    ];
    expect(results[0].data).toEqual({ password: '[REDACTED: 7 bytes]' });
    for (const result of results) {
      expect(JSON.stringify(result)).not.toContain(PASSWORD);
      expect(JSON.stringify(result)).not.toContain('hunter2');
    }
  });

  it('refuses to store a redacted value', async () => {
    const manifest = await tools.ok('kubectl_get', { resource: 'secret', name: 'login' });
    expect(await tools.fail('kubectl_replace', { manifest })).toMatchObject({ code: 400 });
  });

  it('shows that a value would change, but not the value', async () => {
    const manifest = {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: { name: 'login' },
      data: { password: Buffer.from('correct horse').toString('base64') },
    };
    expect(await tools.ok('kubectl_diff', { manifest })).toEqual({
      exists: true,
      changed: true,
      changes: [{ path: '/data/password', from: '[REDACTED: 7 bytes]', to: '[REDACTED: 13 bytes]' }],
    });
  });
});

describe('events', () => {
  beforeAll(async () => {
    const event = (name: string, type: string, minute: number) => ({
      apiVersion: 'v1',
      kind: 'Event',
      metadata: { name },
      involvedObject: { apiVersion: 'v1', kind: 'Pod', name: 'a', namespace: 'read' },
      type,
      reason: name,
      message: `about ${name}`,
      lastTimestamp: `2026-01-01T00:0${minute}:00Z`,
    });
    // Alphabetical order is not chronological order.
    await tools.ok('kubectl_create', { manifest: event('alpha', 'Warning', 3) });
    await tools.ok('kubectl_create', { manifest: event('beta', 'Normal', 1) });
    await tools.ok('kubectl_create', { manifest: event('gamma', 'Warning', 2) });
  });

  const reasons = ({ events }: { events: { reason: string }[] }) => events.map(({ reason }) => reason);

  it('lists the most recent ones in order', async () => {
    expect(reasons(await tools.ok('kubectl_events'))).toEqual(['beta', 'gamma', 'alpha']);
    expect(reasons(await tools.ok('kubectl_events', { limit: 1 }))).toEqual(['alpha']);
    expect(reasons(await tools.ok('kubectl_events', { type: 'Warning' }))).toEqual(['gamma', 'alpha']);
    expect(reasons(await tools.ok('kubectl_events', { resource: 'pod', name: 'b' }))).toEqual([]);
  });

  it('are part of describe', async () => {
    const data = await tools.ok('kubectl_describe', { resource: 'pod', name: 'a' });
    expect(data.object).toMatchObject({ kind: 'Pod', metadata: { name: 'a' } });
    expect(reasons(data)).toEqual(['beta', 'gamma', 'alpha']);
  });
});

describe('kubectl_wait', () => {
  it('returns at once when there is nothing to wait for', async () => {
    const target = { resource: 'pod', timeoutSeconds: 30 };
    expect(await tools.ok('kubectl_wait', { ...target, name: 'a', for: 'create' })).toEqual({ met: true });
    expect(await tools.ok('kubectl_wait', { ...target, name: 'nope', for: 'delete' })).toEqual({ met: true });
  });

  it('reports the conditions it saw when time runs out', async () => {
    const input = {
      resource: 'deploy',
      name: 'web',
      for: 'condition',
      condition: 'Available',
      timeoutSeconds: 0,
    };
    expect(await tools.ok('kubectl_wait', input)).toEqual({ met: false, conditions: [] });
  });

  it('notices when an object goes away', async () => {
    await tools.ok('kubectl_create', { manifest: pod('short-lived') });
    const waiting = tools.ok('kubectl_wait', { resource: 'pod', name: 'short-lived', for: 'delete' });
    await tools.ok('kubectl_delete', { resource: 'pod', name: 'short-lived', gracePeriodSeconds: 0 });
    expect(await waiting).toEqual({ met: true });
  });
});

describe('cluster information', () => {
  it('explains fields', async () => {
    const field = 'spec.template.spec.containers';
    const data = await tools.ok('kubectl_explain', { resource: 'deploy', field });
    expect(data).toMatchObject({ kind: 'Deployment', field, type: '[]Container' });
    expect(data.fields).toContainEqual({
      name: 'name',
      type: 'string',
      required: true,
      description: expect.stringContaining('DNS_LABEL'),
    });
    const error = await tools.fail('kubectl_explain', { resource: 'deploy', field: 'spec.replica' });
    expect(error.hint).toContain('replicas');
  });

  it('lists resource types', async () => {
    const { resources } = await tools.ok('kubectl_api_resources', { group: 'batch' });
    expect(resources).toContainEqual(
      expect.objectContaining({
        name: 'cronjobs',
        shortNames: ['cj'],
        apiVersion: 'batch/v1',
        namespaced: true,
      }),
    );
  });

  it('shows the version and the identity in use', async () => {
    expect(await tools.ok('kubectl_version')).toMatchObject({ major: '1' });
    expect(await tools.ok('kubectl_auth_whoami')).toMatchObject({ username: 'admin' });
  });

  it('checks permissions', async () => {
    expect(await tools.ok('kubectl_auth_can_i', { verb: 'delete', resource: 'deploy' })).toMatchObject({
      allowed: true,
    });
  });
});
