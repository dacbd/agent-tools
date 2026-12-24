import { describe, expect, it } from 'vitest';
import { groupVersionPath } from '../../src/client.js';
import { presentTable } from '../../src/present.js';
import { parseQuantity, toMebibytes, toMillicores } from '../../src/quantity.js';
import { formatSelector, rolloutStatus } from '../../src/workload.js';

describe('paths', () => {
  it('builds paths for core and named groups only', () => {
    expect(groupVersionPath('v1')).toBe('/api/v1');
    expect(groupVersionPath('apps/v1')).toBe('/apis/apps/v1');
    expect(() => groupVersionPath('apps/v1/namespaces')).toThrow('Invalid apiVersion');
    expect(() => groupVersionPath('../v1')).toThrow('Invalid apiVersion');
  });
});

describe('quantities', () => {
  it.each([
    ['250m', 0.25],
    ['2', 2],
    ['1.5Gi', 1.5 * 2 ** 30],
    ['100M', 1e8],
    ['1e3', 1000],
    ['12345n', 12345e-9],
    ['2E', 2e18],
    [undefined, 0],
  ])('parses %s', (quantity, value) => {
    expect(parseQuantity(quantity)).toBeCloseTo(value, 10);
  });

  it('rejects what it cannot parse', () => {
    expect(() => parseQuantity('lots')).toThrow('Invalid quantity');
  });

  it('converts to the units shown to agents', () => {
    expect(toMillicores('1500000n')).toBe(2);
    expect(toMebibytes('131072Ki')).toBe(128);
  });
});

describe('formatSelector', () => {
  it('writes labels and expressions in selector syntax', () => {
    const selector = {
      matchLabels: { app: 'web' },
      matchExpressions: [
        { key: 'tier', operator: 'NotIn', values: ['cache', 'db'] },
        { key: 'canary', operator: 'DoesNotExist' },
      ],
    };
    expect(formatSelector(selector)).toBe('app=web,tier notin (cache,db),!canary');
  });
});

describe('presentTable', () => {
  it('names columns consistently and leaves wide ones out by default', () => {
    const table = {
      kind: 'Table',
      columnDefinitions: [
        { name: 'Name', priority: 0 },
        { name: 'Last Schedule', priority: 0 },
        { name: 'CLUSTER-IP', priority: 1 },
      ],
      rows: [{ cells: ['a', '5m', '10.0.0.1'], object: { metadata: { namespace: 'team' } } }],
    };
    expect(presentTable(table, false)).toEqual([{ namespace: 'team', name: 'a', lastSchedule: '5m' }]);
    expect(presentTable(table, true)).toEqual([
      { namespace: 'team', name: 'a', lastSchedule: '5m', clusterIp: '10.0.0.1' },
    ]);
  });
});

describe('rolloutStatus', () => {
  const deployment = (status: object, spec: object = {}) => ({
    kind: 'Deployment',
    metadata: { generation: 2 },
    spec: { replicas: 3, ...spec },
    status: { observedGeneration: 2, ...status },
  });
  const statefulSet = (status: object, partition = 0) => ({
    kind: 'StatefulSet',
    metadata: { generation: 1 },
    spec: { replicas: 3, updateStrategy: { type: 'RollingUpdate', rollingUpdate: { partition } } },
    status: { observedGeneration: 1, readyReplicas: 3, currentRevision: 'a', updateRevision: 'b', ...status },
  });
  const daemonSet = (status: object, type = 'RollingUpdate') => ({
    kind: 'DaemonSet',
    metadata: { generation: 1 },
    spec: { updateStrategy: { type } },
    status: { observedGeneration: 1, desiredNumberScheduled: 2, ...status },
  });
  const complete = { replicas: 3, updatedReplicas: 3, availableReplicas: 3 };

  it.each([
    ['unobserved change', deployment({ ...complete, observedGeneration: 1 }), false, 'observe'],
    ['partly updated', deployment({ updatedReplicas: 1 }), false, '1 of 3'],
    ['paused', deployment({ updatedReplicas: 1 }, { paused: true }), false, 'paused'],
    ['old replicas left', deployment({ ...complete, replicas: 4 }), false, '1 old'],
    ['not yet available', deployment({ ...complete, availableReplicas: 2 }), false, '2 of 3'],
    ['complete', deployment(complete), true, 'All 3'],
    ['scaled to zero', deployment({}, { replicas: 0 }), true, 'All 0'],
    ['statefulset updating', statefulSet({ updatedReplicas: 1 }), false, '1 of 3'],
    ['statefulset not ready', statefulSet({ readyReplicas: 2 }), false, '2 of 3 pods are ready'],
    ['statefulset complete', statefulSet({ updateRevision: 'a' }), true, 'All 3'],
    ['partition complete', statefulSet({ updatedReplicas: 1 }, 2), true, 'Partitioned'],
    ['partition updating', statefulSet({ updatedReplicas: 0 }, 2), false, '0 of 1'],
    ['daemonset updating', daemonSet({ updatedNumberScheduled: 1 }), false, '1 of 2'],
    ['daemonset complete', daemonSet({ updatedNumberScheduled: 2, numberAvailable: 2 }), true, 'All 2'],
  ])('%s', (_, workload, done, message) => {
    const status = rolloutStatus(workload);
    expect(status).toMatchObject({ done, message: expect.stringContaining(message) });
    expect(status.failed).toBeUndefined();
  });

  it('reports rollouts that will not finish as failed', () => {
    const conditions = [{ type: 'Progressing', reason: 'ProgressDeadlineExceeded', message: 'timed out' }];
    expect(rolloutStatus(deployment({ updatedReplicas: 1, conditions }))).toEqual({
      done: true,
      failed: true,
      message: 'timed out',
    });
    expect(rolloutStatus(daemonSet({}, 'OnDelete'))).toMatchObject({ failed: true });
  });
});
