import { execFile } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { cachePath, download, platform } from './download.js';
import { freePort, ProcessGroup, until } from './process.js';

/**
 * Runs a real API server and etcd from the binaries the Kubernetes project
 * publishes for this purpose ("envtest"). There are no controllers and no
 * kubelet: objects are stored and validated, but no pods run.
 */
const VERSION = '1.38.0';
const SHA512: Record<string, string> = {
  'darwin-amd64':
    'ff557edce4d782b0abdff6537c2f236be762ee28c2c7b61c8db45567f16556e5a1d3caaf37769be8c9d23d7d98e29e91d85d7b346d3640f203d9639034cb3083',
  'darwin-arm64':
    '5b44d798b84c05793e8bf805876dbbe959de8a2ce843b1ff42e6ae1f0dd756d3e41abd84838f94f83d28f1a95f353ac4ad4ac399116abd0ab7308e05a7cbb31b',
  'linux-amd64':
    'ee813fab60c2e8bcfbabf09a725f7078738fcacecefb1fb2e2e5a50799631311ee17503830f502033fc345098023c7d492420332898d573667e68417073a17c9',
  'linux-arm64':
    'ca9ed43ac0d1d8eac0cb7f88b582c0fcc5580845c6ae64b23dd5a04e20e588950182c902f004a2a23d52e55c2948962f36cd2b898b1ae7c00cd9489c8c8f7721',
};

export interface ControlPlane {
  server: string;
  /** Has full access. The server's certificate is self-signed. */
  token: string;
  /** Calls the Kubernetes API with full access. A body that is a string is sent as YAML. */
  request(method: string, path: string, body?: unknown): Promise<unknown>;
  stop(): Promise<void>;
}

export async function startControlPlane(): Promise<ControlPlane> {
  const binaries = await envtest();
  const directory = await mkdtemp(join(tmpdir(), 'control-plane-'));
  const processes = new ProcessGroup();
  const stop = async () => {
    await processes.stop();
    await rm(directory, { recursive: true, force: true });
  };

  try {
    const [etcdPort, peerPort, apiPort] = [await freePort(), await freePort(), await freePort()];
    const etcd = `http://127.0.0.1:${etcdPort}`;
    const peer = `http://127.0.0.1:${peerPort}`;
    processes.start(join(binaries, 'etcd'), {
      'data-dir': join(directory, 'etcd'),
      'listen-client-urls': etcd,
      'advertise-client-urls': etcd,
      'listen-peer-urls': peer,
      'initial-advertise-peer-urls': peer,
      'initial-cluster': `default=${peer}`,
      'unsafe-no-fsync': 'true',
    });

    const token = randomBytes(16).toString('hex');
    const tokens = join(directory, 'tokens.csv');
    await writeFile(tokens, `${token},admin,admin,system:masters\n`);
    const key = join(directory, 'service-account.pem');
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    await writeFile(key, privateKey.export({ type: 'pkcs1', format: 'pem' }));
    processes.start(join(binaries, 'kube-apiserver'), {
      'etcd-servers': etcd,
      'bind-address': '127.0.0.1',
      'secure-port': String(apiPort),
      'cert-dir': join(directory, 'certs'),
      'token-auth-file': tokens,
      'authorization-mode': 'RBAC',
      'service-account-issuer': 'https://localhost',
      'service-account-key-file': key,
      'service-account-signing-key-file': key,
      'service-cluster-ip-range': '10.0.0.0/24',
      // Pods would need a service account, which only the controllers create.
      'disable-admission-plugins': 'ServiceAccount',
    });

    const server = `https://127.0.0.1:${apiPort}`;
    const call = (method: string, path: string, body?: unknown) =>
      callApi(server + path, method, token, body);
    // Created by the API server once it is fully up.
    await until('the API server is ready', processes, () => call('GET', '/api/v1/namespaces/default'));
    return { server, token, request: call, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function envtest(): Promise<string> {
  const target = cachePath(`envtest/${VERSION}-${platform}`);
  const binaries = join(target, 'controller-tools/envtest');
  if (existsSync(binaries)) return binaries;

  const release = `envtest-v${VERSION}`;
  const archive = await download(
    `https://github.com/kubernetes-sigs/controller-tools/releases/download/${release}/${release}-${platform}.tar.gz`,
    SHA512[platform],
    `envtest/${VERSION}-${platform}.tar.gz`,
  );
  const partial = `${target}.${randomUUID()}`;
  await mkdir(partial);
  await promisify(execFile)('tar', ['-xzf', archive, '-C', partial]);
  // Fails if another run was faster, in which case its result is just as good.
  await rename(partial, target).catch(() => rm(partial, { recursive: true }));
  return binaries;
}

/**
 * Calls the API of a control plane that was started elsewhere, which is where
 * Vitest's global setup runs. Not `fetch`, which cannot be told to accept a
 * self-signed certificate.
 */
export function callApi(url: string, method: string, token: string, body?: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const isYaml = typeof body === 'string';
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': isYaml ? 'application/yaml' : 'application/json',
    };
    const call = request(url, { method, headers, rejectUnauthorized: false }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        text += chunk;
      });
      response.on('end', () => {
        if ((response.statusCode ?? 500) >= 300) reject(new Error(`${method} ${url} failed: ${text}`));
        else resolve(JSON.parse(text));
      });
    });
    call.on('error', reject);
    call.end(isYaml || body === undefined ? body : JSON.stringify(body));
  });
}
