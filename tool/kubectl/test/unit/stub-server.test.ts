import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, toolCaller } from '../helpers.js';

/** Covers what the integration tests cannot: container logs, metrics, and failures. */
type Handler = (url: URL, request: IncomingMessage, response: ServerResponse) => unknown;

let server: Server;
let handler: Handler;
let requests: IncomingMessage[];

beforeEach(async () => {
  requests = [];
  server = createServer((request, response) => {
    requests.push(request);
    const url = new URL(request.url ?? '', 'http://stub');
    const body = DISCOVERY[url.pathname] ?? handler(url, request, response);
    if (body === undefined) return;
    if (typeof body !== 'string') response.setHeader('Content-Type', 'application/json');
    response.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});

afterEach(() => {
  server.closeAllConnections();
  server.close();
});

const DISCOVERY: Record<string, unknown> = {
  '/api/v1': {
    resources: [
      { name: 'pods', kind: 'Pod', namespaced: true, verbs: ['get'], shortNames: ['po'] },
      { name: 'pods/log', kind: 'Pod', namespaced: true, verbs: ['get'] },
      { name: 'nodes', kind: 'Node', namespaced: false, verbs: ['list'] },
    ],
  },
  '/apis/metrics.k8s.io/v1beta1': {
    resources: [
      { name: 'pods', kind: 'PodMetrics', namespaced: true, verbs: ['list'] },
      { name: 'nodes', kind: 'NodeMetrics', namespaced: false, verbs: ['list'] },
    ],
  },
};

function tools() {
  const { port } = server.address() as AddressInfo;
  return toolCaller({ client: connect(`http://127.0.0.1:${port}`, 'secret-token', 'team'), advanced: true });
}

describe('kubectl_logs', () => {
  it('reads the end of the log from the default namespace', async () => {
    let url: URL | undefined;
    handler = (requested) => {
      url = requested;
      return 'line 1\nline 2\n';
    };
    const data = await tools().ok('kubectl_logs', { pod: 'web', previous: true });
    expect(data).toEqual({ pod: 'web', namespace: 'team', logs: 'line 1\nline 2\n' });
    expect(url?.pathname).toBe('/api/v1/namespaces/team/pods/web/log');
    expect(Object.fromEntries(url?.searchParams ?? [])).toEqual({ tailLines: '100', previous: 'true' });
  });

  it('keeps the newest part of a log that is too long', async () => {
    handler = () => `${'x'.repeat(60_000)}the end`;
    const { logs, truncated } = await tools().ok('kubectl_logs', { pod: 'web' });
    expect(logs).toHaveLength(50_000);
    expect(logs).toMatch(/the end$/);
    expect(truncated).toBeTruthy();
  });
});

describe('kubectl_top', () => {
  it('adds up containers and sorts by CPU', async () => {
    const pod = (name: string, ...cpus: string[]) => ({
      metadata: { name, namespace: 'team' },
      containers: cpus.map((cpu, index) => ({ name: `c${index}`, usage: { cpu, memory: '64Mi' } })),
    });
    handler = () => ({ items: [pod('idle', '1m'), pod('busy', '200m', '50m')] });
    expect(await tools().ok('kubectl_top', { resource: 'pods' })).toEqual({
      pods: [
        {
          namespace: 'team',
          name: 'busy',
          cpuMillicores: 250,
          memoryMiB: 128,
          containers: [
            { name: 'c0', cpuMillicores: 200, memoryMiB: 64 },
            { name: 'c1', cpuMillicores: 50, memoryMiB: 64 },
          ],
        },
        { namespace: 'team', name: 'idle', cpuMillicores: 1, memoryMiB: 64 },
      ],
    });
  });

  it('relates node usage to what is allocatable', async () => {
    handler = ({ pathname }) =>
      pathname.startsWith('/apis')
        ? { items: [{ metadata: { name: 'n1' }, usage: { cpu: '500m', memory: '1Gi' } }] }
        : { items: [{ metadata: { name: 'n1' }, status: { allocatable: { cpu: '2', memory: '4Gi' } } }] };
    expect(await tools().ok('kubectl_top', { resource: 'nodes' })).toEqual({
      nodes: [{ name: 'n1', cpuMillicores: 500, memoryMiB: 1024, cpuPercent: 25, memoryPercent: 25 }],
    });
  });
});

describe('failures', () => {
  it('passes on what the API server said', async () => {
    handler = (_, __, response) => {
      response.statusCode = 403;
      return { kind: 'Status', reason: 'Forbidden', message: 'pods "web" is forbidden', code: 403 };
    };
    expect(await tools().fail('kubectl_get', { resource: 'pods', name: 'web' })).toEqual({
      code: 403,
      reason: 'Forbidden',
      message: 'pods "web" is forbidden',
    });
  });

  it('copes with errors that are not from Kubernetes', async () => {
    handler = (_, __, response) => {
      response.statusCode = 502;
      return '<h1>Bad gateway</h1>';
    };
    expect(await tools().fail('kubectl_get', { resource: 'pods' })).toEqual({
      code: 502,
      reason: 'HTTP502',
      message: '<h1>Bad gateway</h1>',
    });
  });

  it('reports an unreachable cluster without revealing credentials', async () => {
    const { fail } = toolCaller({ client: connect('http://127.0.0.1:1', 'secret-token') });
    const error = await fail('kubectl_get', { resource: 'pods' });
    expect(error.reason).toBe('ClientError');
    expect(JSON.stringify(error)).not.toContain('secret-token');
  });

  it('sends no request for a name that would change the path', async () => {
    handler = () => ({});
    const error = await tools().fail('kubectl_get', { resource: 'pods', name: '..' });
    expect(error.message).toBe('Invalid name ".."');
    expect(requests.map(({ url }) => url)).toEqual(['/api/v1']);
  });
});

it('stops when the agent run is cancelled', async () => {
  handler = () => undefined;
  const controller = new AbortController();
  const pending = tools().call('kubectl_get', { resource: 'pods' }, controller.signal);
  setTimeout(() => controller.abort(new Error('cancelled')), 50);
  await expect(pending).rejects.toThrow('cancelled');
});

it('looks up resource types once', async () => {
  handler = () => ({ items: [] });
  const { ok } = tools();
  await ok('kubectl_get', { resource: 'po', output: 'full' });
  await ok('kubectl_get', { resource: 'Pod', output: 'full' });
  expect(requests.filter(({ url }) => url === '/api/v1')).toHaveLength(1);
});
