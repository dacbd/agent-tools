import { describe, expect, it } from 'vitest';
import { isSettled } from '../../src/application.js';
import { ignoredFields } from '../../src/present.js';
import { imageName } from '../../src/tools/write.js';
import type { Application } from '../../src/types.js';

describe('isSettled', () => {
  const app = (status: object, operation?: object) => ({ operation, status }) as unknown as Application;
  const finished = { phase: 'Succeeded', startedAt: '', finishedAt: '2026-01-01T00:00:10Z' };

  it('waits for an operation to start, finish, and be taken into account', () => {
    expect(isSettled(app({}))).toBe(true);
    expect(isSettled(app({ operationState: finished }, {}))).toBe(false);
    expect(isSettled(app({ operationState: { ...finished, finishedAt: undefined } }))).toBe(false);
    const reconciledAt = (time: string) => app({ operationState: finished, reconciledAt: time });
    expect(isSettled(reconciledAt('2026-01-01T00:00:09Z'))).toBe(false);
    expect(isSettled(reconciledAt('2026-01-01T00:00:10Z'))).toBe(true);
  });

  it('does not wait for a dry run to have an effect', () => {
    const operationState = { ...finished, operation: { sync: { dryRun: true } } };
    expect(isSettled(app({ operationState, reconciledAt: '2026-01-01T00:00:00Z' }))).toBe(true);
  });
});

describe('ignoredFields', () => {
  it('reports what was lost, but not defaults that were left out', () => {
    const sent = { source: { path: 'a', pathh: 'b' }, syncPolicy: { automated: { prune: false } }, list: [] };
    expect(ignoredFields(sent, { source: { path: 'a' }, added: 1 })).toEqual({
      ignoredFields: ['/source/pathh'],
    });
    expect(ignoredFields({ a: 1 }, { a: 1, b: 2 })).toBe(false);
  });
});

it.each([
  ['example/api:v2', 'example/api'],
  ['localhost:5000/api', 'localhost:5000/api'],
  ['localhost:5000/api:v1', 'localhost:5000/api'],
  ['api@sha256:abc', 'api'],
  ['api=example/api:v2', 'api'],
])('knows that the override %s is for %s', (override, name) => {
  expect(imageName(override)).toBe(name);
});
