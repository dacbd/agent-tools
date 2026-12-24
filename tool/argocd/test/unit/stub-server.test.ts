import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { toolCaller } from '@agent-tools/core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type ArgocdToolsConfig, setupArgocdTools } from '../../src/index.js';

/** Covers what the integration tests cannot: logs, actions of special resources, and failures. */
type Handler = (url: URL, request: Request, response: ServerResponse) => unknown;
type Request = IncomingMessage & { json?: unknown };

let server: Server;
let handler: Handler;
let requests: Request[];

beforeEach(async () => {
  requests = [];
  server = createServer(async (request: Request, response) => {
    const chunks = await request.toArray();
    if (chunks.length > 0) request.json = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(request);
    const body = handler(new URL(request.url ?? '', 'http://stub'), request, response);
    if (body === undefined) return;
    response.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});

afterEach(() => {
  server.closeAllConnections();
  server.close();
});

function tools(config: Partial<ArgocdToolsConfig> = {}) {
  const { port } = server.address() as AddressInfo;
  const connection = { url: `http://127.0.0.1:${port}`, token: 'secret-token' };
  return toolCaller(setupArgocdTools({ ...connection, mode: 'destructive', advanced: true, ...config }));
}

const log = (podName: string, content: string) => ({
  result: { podName, content, timeStampStr: '2026-01-01T00:00:00Z', last: false },
});
const END = { result: { podName: '', content: '', last: true } };
const lines = (...messages: object[]) => messages.map((message) => JSON.stringify(message)).join('\n');

const TREE = {
  nodes: [
    { group: 'apps', version: 'v1', kind: 'Deployment', namespace: 'shop', name: 'api', uid: '1' },
    { version: 'v1', kind: 'Pod', namespace: 'shop', name: 'api-1', uid: '2' },
    {
      group: 'numaflow.numaproj.io',
      version: 'v1',
      kind: 'Pipeline',
      namespace: 'shop',
      name: 'p',
      uid: '3',
    },
  ],
};

describe('argocd_app_logs', () => {
  const withLogs =
    (body: string): Handler =>
    ({ pathname }) =>
      pathname.endsWith('/resource-tree') ? TREE : body;

  it('reads the end of the log of one pod', async () => {
    handler = withLogs(lines(log('api-1', 'one'), log('api-1', 'two'), END));
    const data = await tools().ok('argocd_app_logs', { name: 'web', resourceName: 'api-1' });
    expect(data).toEqual({ pods: ['api-1'], logs: 'one\ntwo' });
    const url = new URL(requests.at(-1)?.url ?? '', 'http://stub');
    expect(url.pathname).toBe('/api/v1/applications/web/logs');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      kind: 'Pod',
      namespace: 'shop',
      resourceName: 'api-1',
      tailLines: '100',
      follow: 'false',
    });
  });

  it('tells the pods of a workload apart', async () => {
    handler = withLogs(lines(log('api-1', 'one'), log('api-2', 'two'), END));
    const input = { name: 'web', kind: 'deployment', resourceName: 'api' };
    const { logs } = await tools().ok('argocd_app_logs', input);
    expect(logs).toBe('[api-1] one\n[api-2] two');
    expect(requests.at(-1)?.url).toContain('kind=Deployment&');
    expect(requests.at(-1)?.url).toContain('group=apps');
  });

  it('keeps the newest part of a log that is too long', async () => {
    handler = withLogs(lines(log('api-1', 'x'.repeat(60_000)), log('api-1', 'the end'), END));
    const { logs, truncated } = await tools().ok('argocd_app_logs', { name: 'web', resourceName: 'api-1' });
    expect(logs).toHaveLength(50_000);
    expect(logs).toMatch(/the end$/);
    expect(truncated).toBeTruthy();
  });

  it('notices a failure halfway', async () => {
    handler = withLogs(lines(log('api-1', 'one'), { error: { grpc_code: 7, message: 'permission denied' } }));
    const error = await tools().fail('argocd_app_logs', { name: 'web', resourceName: 'api-1' });
    expect(error).toEqual({ reason: 'PermissionDenied', message: 'permission denied' });
  });

  it('does not mistake a missing pod for an empty log', async () => {
    handler = withLogs('');
    const error = await tools().fail('argocd_app_logs', { name: 'web', resourceName: 'gone' });
    expect(error.message).toBe('Application "web" has no Pod "gone" in its cluster');
  });
});

describe('argocd_app_run_action', () => {
  const input = { name: 'web', resource: { kind: 'Pipeline', name: 'p' } };

  it('passes on parameters', async () => {
    handler = ({ pathname }) => (pathname.endsWith('/resource-tree') ? TREE : {});
    await tools().ok('argocd_app_run_action', { ...input, action: 'pause', parameters: { minutes: '5' } });
    expect(requests.at(-1)?.url).toBe('/api/v1/applications/web/resource/actions/v2');
    expect(requests.at(-1)?.json).toMatchObject({
      action: 'pause',
      group: 'numaflow.numaproj.io',
      resourceName: 'p',
      resourceActionParameters: [{ name: 'minutes', value: '5' }],
    });
  });

  it.each(['delete', 'allow-data-loss'])('refuses to run %s', async (action) => {
    handler = () => TREE;
    const error = await tools({ mode: 'operate' }).fail('argocd_app_run_action', { ...input, action });
    expect(error.reason).toBe('BadRequest');
    expect(requests).toEqual([]);
  });
});

describe('argocd_app_set', () => {
  it('changes only the parameters and images it is given', async () => {
    const source = {
      repoURL: 'r',
      helm: {
        releaseName: 'web',
        parameters: [
          { name: 'tag', value: 'v1', forceString: true },
          { name: 'debug', value: 'true' },
        ],
      },
      kustomize: { images: ['example/api:v1', 'proxy=example/proxy:v1'] },
    };
    handler = () => ({ metadata: { name: 'web' }, spec: { source } });
    const { changes } = await tools().ok('argocd_app_set', {
      name: 'web',
      helmParameters: { tag: 'v2', debug: null, replicas: 2 },
      kustomizeImages: ['example/api:v2', 'other:v1'],
    });
    expect(changes.length).toBeGreaterThan(0);

    const sent = requests.at(-1)?.json as { patch: string } | undefined;
    expect(sent).toMatchObject({ patchType: 'json' });
    expect(JSON.parse(sent?.patch ?? '')).toEqual([
      // Guards against overwriting a change made in the meantime.
      { op: 'test', path: '/spec/source', value: source },
      {
        op: 'replace',
        path: '/spec/source',
        value: {
          repoURL: 'r',
          helm: {
            releaseName: 'web',
            parameters: [
              { name: 'tag', value: 'v2', forceString: true },
              { name: 'replicas', value: '2' },
            ],
          },
          kustomize: { images: ['example/api:v2', 'proxy=example/proxy:v1', 'other:v1'] },
        },
      },
    ]);
  });
});

describe('argocd_app_sync_force', () => {
  it("adds to the application's own options instead of dropping them", async () => {
    const app = {
      metadata: { name: 'web', generation: 1 },
      spec: { source: {}, syncPolicy: { syncOptions: ['CreateNamespace=true'] } },
    };
    handler = () => app;
    await tools().ok('argocd_app_sync_force', { name: 'web', replace: true, force: true });
    expect(requests.find(({ method }) => method === 'POST')?.json).toEqual({
      prune: false,
      strategy: { hook: { force: true } },
      syncOptions: { items: ['CreateNamespace=true', 'Replace=true'] },
    });
  });
});

describe('argocd_repo_charts', () => {
  it('shows the latest versions only', async () => {
    const versions = Array.from({ length: 200 }, (_, index) => `1.0.${200 - index}`);
    handler = () => ({ items: [{ name: 'redis', versions }, { name: 'nginx' }] });
    const repoURL = 'https://charts.example.com/stable';
    const { charts } = await tools().ok('argocd_repo_charts', { repoURL });
    expect(charts).toEqual([
      { name: 'redis', versionCount: 200, versions: versions.slice(0, 5) },
      { name: 'nginx', versionCount: 0, versions: [] },
    ]);
    expect(requests[0]?.url).toBe(
      '/api/v1/repositories/https%3A%2F%2Fcharts.example.com%2Fstable/helmcharts',
    );
  });
});

describe('credentials', () => {
  it('are never part of what is listed', async () => {
    const secret = 'hunter2';
    handler = ({ pathname }) =>
      pathname.endsWith('clusters')
        ? { items: [{ name: 'c', server: 's', config: { bearerToken: secret } }] }
        : { items: [{ repo: 'r', username: secret, password: secret, connectionState: {} }] };
    const { ok } = tools();
    const listed = [await ok('argocd_cluster_list'), await ok('argocd_repo_list')];
    expect(JSON.stringify(listed)).not.toContain(secret);
  });
});

describe('failures', () => {
  const failsWith =
    (status: number, body: unknown): Handler =>
    (_, __, response) => {
      response.statusCode = status;
      return body;
    };

  it('passes on what Argo CD said', async () => {
    handler = failsWith(404, { error: 'not found', code: 5, message: 'project "x" not found' });
    expect(await tools().fail('argocd_proj_get', { name: 'x' })).toEqual({
      code: 404,
      reason: 'NotFound',
      message: 'project "x" not found',
    });
  });

  it('copes with errors that are not from Argo CD', async () => {
    handler = failsWith(502, '<h1>Bad gateway</h1>');
    expect(await tools().fail('argocd_app_list')).toEqual({
      code: 502,
      reason: 'HTTP502',
      message: '<h1>Bad gateway</h1>',
    });
  });

  it('notices that something else is answering', async () => {
    handler = () => '<html>Please log in</html>';
    expect(await tools().fail('argocd_app_list')).toMatchObject({ reason: 'UnexpectedResponse' });
  });

  it('does not follow redirects, which could take the token elsewhere', async () => {
    handler = (_, __, response) => {
      response.statusCode = 307;
      response.setHeader('Location', '/elsewhere');
      return '';
    };
    const error = await tools().fail('argocd_app_sync', { name: 'web' });
    expect(error).toMatchObject({ code: 307, reason: 'Redirected' });
    expect(error.message).toContain('/elsewhere');
    expect(requests).toHaveLength(1);
  });

  it('reports an unreachable server without revealing the token', async () => {
    const error = await tools({ url: 'http://127.0.0.1:1' }).fail('argocd_app_list');
    expect(error.reason).toBe('ClientError');
    expect(JSON.stringify(error)).not.toContain('secret-token');
  });

  it('sends no request for a name that would change the path', async () => {
    handler = () => ({});
    const { fail } = tools();
    // Would otherwise delete the repository, project or application one level up.
    expect((await fail('argocd_proj_delete', { name: '..' })).message).toBe('Invalid project name ".."');
    expect((await fail('argocd_app_delete', { name: 'web/resource' })).reason).toBe('BadRequest');
    expect((await fail('argocd_repo_delete', { repoURL: '..' })).reason).toBe('BadRequest');
    expect(requests).toEqual([]);
  });
});

describe('the connection', () => {
  it('keeps the path that Argo CD is served from', async () => {
    handler = () => ({ items: null });
    const { port } = server.address() as AddressInfo;
    await tools({ url: `http://127.0.0.1:${port}/argo-cd/` }).ok('argocd_app_list');
    expect(requests[0]?.url).toMatch(/^\/argo-cd\/api\/v1\/applications\?/);
    expect(requests[0]?.headers.authorization).toBe('Bearer secret-token');
  });

  it('uses the given fetch', async () => {
    const fetch = async () => new Response('{"items":[]}');
    expect(await tools({ fetch }).ok('argocd_app_list')).toEqual({ count: 0, applications: [] });
  });

  it('stops when the agent run is cancelled', async () => {
    handler = () => undefined;
    const controller = new AbortController();
    const pending = tools().call('argocd_app_list', {}, controller.signal);
    setTimeout(() => controller.abort(new Error('cancelled')), 50);
    await expect(pending).rejects.toThrow('cancelled');
  });
});
