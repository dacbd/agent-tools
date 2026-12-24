import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import {
  type ControlPlane,
  download,
  freePort,
  ProcessGroup,
  platform,
  startControlPlane,
  until,
} from '@agent-tools/test-cluster';
import type { TestProject } from 'vitest/node';
import { startRedis } from './redis.js';

/**
 * Runs Argo CD outside of a cluster, the way its own developers do. The CLI
 * that is published for every platform contains all of the components.
 */
const VERSION = '3.6.7';
const SHA256: Record<string, string> = {
  'darwin-amd64': '074d70b74141389e105e8a774273fd7e858ba1604ae6d4f8fe0bf730d6c05d47',
  'darwin-arm64': '168a58e90048f265b832d404e6fc892067279c8d7f163a8b28c6840bf3571404',
  'linux-amd64': 'ba0626c66c1edb9f2e0b19ed3bae641c9994c915abb586e3ff226a58bd19034b',
  'linux-arm64': '073bd0bb7efd6c3d095aeed40b251e59146cec8cb29b75131a343c9679864bc4',
};
const CRDS: Record<string, string> = {
  application:
    '1fa82c9b22b5abfbd80377a1093bfadda923ad0255e2b7bf152084b8efe3b1e2f897d21d9c0cf21dcbfa5cf692c7b0c88e2aabfc11ed794944473b5d0c46ebdf',
  applicationset:
    '8308a80d8e726f2b998719d60c10ab40601839c7571a18c84e660f9109c2b0910787a31e4486d3a8742c12e940b271341bee4122e4773e6835d14e1a505352ea',
  appproject:
    '88ae7f82e55d91575553fc2d29c8e22e9036bed7f131bd2fb1f6f33cf75afe27cebde9e371694c0644fd70e1643a53d8ef4a2cc43fd239d6754689b9a1e9c83d',
};
const NAMESPACE = 'argocd';

declare module 'vitest' {
  export interface ProvidedContext {
    url: string;
    token: string;
    /** A Git repository with the manifests in `REPOSITORY`. */
    repository: string;
    kubernetes: { server: string; token: string };
  }
}

const configMap = (name: string, data: Record<string, string>) =>
  JSON.stringify({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name }, data }, null, 2);

/** Two commits, so there is something to roll back to. */
const REPOSITORY = [
  {
    message: 'Add the first version',
    files: {
      'web/config.json': configMap('web', { version: '1' }),
      'web/secret.json': JSON.stringify({
        apiVersion: 'v1',
        kind: 'Secret',
        metadata: { name: 'login' },
        stringData: { password: 'hunter2' },
      }),
      'other/config.json': configMap('other', { version: '1' }),
      'workload/deployment.json': JSON.stringify({
        apiVersion: 'apps/v1',
        kind: 'Deployment',
        metadata: { name: 'api' },
        spec: {
          selector: { matchLabels: { app: 'api' } },
          template: {
            metadata: { labels: { app: 'api' } },
            spec: { containers: [{ name: 'api', image: 'api:1' }] },
          },
        },
      }),
    },
  },
  {
    message: 'Upgrade to version 2',
    files: { 'web/config.json': configMap('web', { version: '2' }) },
  },
];

export default async function setup(project: TestProject) {
  const [binary, ...crds] = await Promise.all([
    download(
      `https://github.com/argoproj/argo-cd/releases/download/v${VERSION}/argocd-${platform}`,
      SHA256[platform],
      `argocd/${VERSION}-${platform}`,
    ),
    ...Object.entries(CRDS).map(([name, checksum]) =>
      download(
        `https://raw.githubusercontent.com/argoproj/argo-cd/v${VERSION}/manifests/crds/${name}-crd.yaml`,
        checksum,
        `argocd/${VERSION}-${name}-crd.yaml`,
      ),
    ),
  ]);
  const directory = await mkdtemp(join(tmpdir(), 'argocd-'));
  const cluster = await startControlPlane();
  const redis = await startRedis();
  const processes = new ProcessGroup();
  const stop = async () => {
    await processes.stop();
    redis.stop();
    await cluster.stop();
    // The repo server removes its own access to the repositories it has cloned.
    await promisify(execFile)('chmod', ['-R', 'u+rwx', directory]);
    await rm(directory, { recursive: true, force: true });
  };

  try {
    await install(cluster, crds);
    const repository = await createRepository(join(directory, 'repository'));
    const url = await start(binary, processes, cluster, redis.port, directory);
    const token = await until('Argo CD accepts logins', processes, () => login(url, cluster));
    await until('Argo CD has reached the test cluster', processes, () =>
      assertTestCluster(url, token, cluster),
    );
    project.provide('url', url);
    project.provide('token', token);
    project.provide('repository', repository);
    project.provide('kubernetes', { server: cluster.server, token: cluster.token });
  } catch (error) {
    await stop();
    throw error;
  }
  return stop;
}

async function install(cluster: ControlPlane, crds: string[]): Promise<void> {
  const labels = { 'app.kubernetes.io/part-of': 'argocd' };
  const core = `/api/v1/namespaces/${NAMESPACE}`;
  await cluster.request('POST', '/api/v1/namespaces', { metadata: { name: NAMESPACE } });
  for (const crd of crds) {
    const path = '/apis/apiextensions.k8s.io/v1/customresourcedefinitions';
    await cluster.request('POST', path, await readFile(crd, 'utf8'));
  }
  for (const name of ['argocd-cm', 'argocd-rbac-cm']) {
    await cluster.request('POST', `${core}/configmaps`, { metadata: { name, labels } });
  }
  await cluster.request('POST', `${core}/secrets`, { metadata: { name: 'argocd-secret', labels } });
}

async function createRepository(directory: string): Promise<string> {
  await mkdir(directory);
  const git = (...args: string[]) => promisify(execFile)('git', args, { cwd: directory });
  await git('init', '--quiet', '--initial-branch=main');
  await git('config', 'user.name', 'Test Author');
  await git('config', 'user.email', 'author@example.com');
  await git('config', 'commit.gpgsign', 'false');
  for (const { message, files } of REPOSITORY) {
    for (const [name, content] of Object.entries(files)) {
      await mkdir(dirname(join(directory, name)), { recursive: true });
      await writeFile(join(directory, name), content);
    }
    await git('add', '.');
    await git('commit', '--quiet', '--message', message);
  }
  await git('tag', 'v1', 'HEAD~1');
  return `file://${directory}`;
}

async function start(
  binary: string,
  processes: ProcessGroup,
  cluster: ControlPlane,
  redisPort: number,
  directory: string,
): Promise<string> {
  const kubeconfig = join(directory, 'kubeconfig');
  await writeFile(
    kubeconfig,
    JSON.stringify({
      apiVersion: 'v1',
      kind: 'Config',
      clusters: [{ name: 'test', cluster: { server: cluster.server, 'insecure-skip-tls-verify': true } }],
      users: [{ name: 'test', user: { token: cluster.token } }],
      contexts: [{ name: 'test', context: { cluster: 'test', user: 'test', namespace: NAMESPACE } }],
      'current-context': 'test',
    }),
  );
  for (const name of ['tls', 'ssh', 'gpg', 'work', 'bin']) await mkdir(join(directory, name));
  // Checks commit signatures. It comes with the container image, and there are none to check here.
  await writeFile(join(directory, 'bin/git-verify-wrapper.sh'), '#!/bin/sh\n', { mode: 0o755 });
  const env = {
    // Together, these make the "in-cluster" destination mean the test cluster.
    ARGOCD_FAKE_IN_CLUSTER: 'true',
    KUBECONFIG: kubeconfig,
    HOME: directory,
    ARGOCD_GPG_ENABLED: 'false',
    ARGOCD_TLS_DATA_PATH: join(directory, 'tls'),
    ARGOCD_SSH_DATA_PATH: join(directory, 'ssh'),
    ARGOCD_GNUPGHOME: join(directory, 'gpg'),
    ARGOCD_PLUGINSOCKFILEPATH: directory,
    PATH: `${join(directory, 'bin')}:${process.env.PATH}`,
    TMPDIR: join(directory, 'work'),
    HOSTNAME: 'argocd-application-controller-0',
  };
  const run = (name: string, flags: Record<string, string>) =>
    processes.start(binary, { loglevel: 'warn', ...flags }, { ...env, ARGOCD_BINARY_NAME: name });

  const redis = `127.0.0.1:${redisPort}`;
  const repoPort = await freePort();
  const repoServer = `127.0.0.1:${repoPort}`;
  const metrics = async () => ({ 'metrics-port': String(await freePort()) });
  run('argocd-repo-server', { redis, address: '127.0.0.1', port: String(repoPort), ...(await metrics()) });
  run('argocd-application-controller', {
    redis,
    kubeconfig,
    namespace: NAMESPACE,
    'repo-server': repoServer,
    ...(await metrics()),
  });
  const port = await freePort();
  run('argocd-server', {
    redis,
    kubeconfig,
    namespace: NAMESPACE,
    'repo-server': repoServer,
    insecure: 'true',
    address: '127.0.0.1',
    'metrics-address': '127.0.0.1',
    port: String(port),
    ...(await metrics()),
  });
  return `http://127.0.0.1:${port}`;
}

async function login(url: string, cluster: ControlPlane): Promise<string> {
  const path = `/api/v1/namespaces/${NAMESPACE}/secrets/argocd-initial-admin-secret`;
  const secret = (await cluster.request('GET', path)) as { data: { password: string } };
  const password = Buffer.from(secret.data.password, 'base64').toString();
  const response = await fetch(`${url}/api/v1/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password }),
  });
  if (!response.ok) throw new Error(`Login failed: ${await response.text()}`);
  return ((await response.json()) as { token: string }).token;
}

/**
 * Makes sure that Argo CD deploys to the test cluster and nowhere else. It is
 * good at finding clusters: inside a pod, it would use the one the pod runs in.
 */
async function assertTestCluster(url: string, token: string, cluster: ControlPlane): Promise<void> {
  const response = await fetch(`${url}/api/v1/clusters`, { headers: { Authorization: `Bearer ${token}` } });
  const { items } = (await response.json()) as { items: { serverVersion?: string }[] };
  const { gitVersion } = (await cluster.request('GET', '/version')) as { gitVersion: string };
  const versions = items.map(({ serverVersion }) => serverVersion?.replace(/^v/, ''));
  if (versions.length !== 1 || versions[0] !== gitVersion.replace(/^v/, '')) {
    throw new Error(`Argo CD uses clusters with versions ${versions}, not the test cluster`);
  }
}
