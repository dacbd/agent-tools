import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { download, freePort, ProcessGroup, platform, until } from '@agent-tools/test-cluster';
import { startModel } from './model.js';

const run = promisify(execFile);

const VERSION = '1.19.6';
const SHA512: Record<string, string> = {
  'darwin-amd64':
    'ef400872c8e1f72c2c87e72e4664a433388a9bf768274bbd27fe41bd4fd9081a5160f5a52aea4635615136e6b7c5f8cca928c6b8099b408d878c5a4dfb538fca',
  'darwin-arm64':
    '1998c4b0e4e5aff7bc7d417e96c16d4c918d2321df51970df7e88deae5c06ec1fab753c900166b584fb92eedab697ee0fc45175c2081f4d27d2f403231c5a428',
  'linux-amd64':
    '494412d36deee3afb6fb03147a3d429bc5521691d477673a70ee26dabeecb9168282b7488d1d625ebede6e5df5c5bfe01f36984bae719e3d5fc51a87a73854d4',
  'linux-arm64':
    '5a79597ba060c4a31e6ae9e25ab7e228d4aadad933e051b001db0131e37958fc2cc54455bba426d9e42ebf54af98960612634ac7255f5f79b5c28aef70ff9cf5',
};

export interface OpencodeServer {
  url: string;
  password: string;
  /** Where the tests create their projects. */
  projects: string;
  stop(): Promise<void>;
}

/** Runs a real opencode server that only knows the scripted model. */
export async function startServer(): Promise<OpencodeServer> {
  const binary = await opencode();
  // Resolved because opencode reports real paths, and the temporary directory is a link on macOS.
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'opencode-')));
  const model = await startModel();
  const processes = new ProcessGroup();
  const stop = async () => {
    await processes.stop();
    model.stop();
    await rm(directory, { recursive: true, force: true });
  };

  try {
    const [home, projects] = [join(directory, 'home'), join(directory, 'projects')];
    await mkdir(home);
    await mkdir(projects);
    const port = await freePort();
    const password = randomBytes(16).toString('hex');
    const config = {
      autoupdate: false,
      share: 'disabled',
      enabled_providers: ['scripted'],
      model: 'scripted/scripted',
      provider: {
        scripted: {
          npm: '@ai-sdk/openai-compatible',
          name: 'Scripted',
          options: { baseURL: model.url, apiKey: 'model-secret' },
          models: {
            scripted: { name: 'Scripted', tool_call: true, limit: { context: 100_000, output: 8_000 } },
          },
        },
      },
    };
    const env = {
      // Its own home, so that it finds no accounts or settings of whoever runs the tests.
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
      OPENCODE_SERVER_PASSWORD: password,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
      OPENCODE_DISABLE_MODELS_FETCH: 'true',
      OPENCODE_DISABLE_AUTOUPDATE: 'true',
      OPENCODE_DISABLE_LSP_DOWNLOAD: 'true',
      OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
      // It installs its plugin package in the background, which has to fail quickly.
      npm_config_registry: 'http://127.0.0.1:9',
    };
    // Also its own working directory, because it opens that as a project.
    processes.start(binary, ['serve', '--hostname=127.0.0.1', `--port=${port}`], env, home);

    const url = `http://127.0.0.1:${port}`;
    const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
    await until('opencode is ready', processes, async () => {
      // A request that arrives while it is starting is never answered.
      const signal = AbortSignal.timeout(1_000);
      const response = await fetch(`${url}/global/health`, { headers: { authorization }, signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    });
    return { url, password, projects, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** Creates a Git repository with one commit, and returns its directory. */
export async function createProject(projects: string, name: string): Promise<string> {
  const directory = join(projects, name);
  await mkdir(directory);
  await writeFile(join(directory, 'README.md'), `# ${name}\n`);
  const git = (...args: string[]) =>
    run('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
      cwd: directory,
      env: { PATH: process.env.PATH, HOME: directory, GIT_CONFIG_NOSYSTEM: '1' },
    });
  await git('init', '--quiet', '--initial-branch=main');
  await git('add', '.');
  await git('commit', '--quiet', '--message=Initial commit');
  return directory;
}

async function opencode(): Promise<string> {
  const name = `opencode-${process.platform}-${process.arch}`;
  const archive = await download(
    `https://registry.npmjs.org/${name}/-/${name}-${VERSION}.tgz`,
    SHA512[platform],
    `opencode/${VERSION}-${platform}.tgz`,
  );
  const target = archive.replace(/\.tgz$/, '');
  const binary = join(target, 'package/bin/opencode');
  if (existsSync(binary)) return binary;
  const partial = `${target}.${randomUUID()}`;
  await mkdir(partial);
  await run('tar', ['-xzf', archive, '-C', partial]);
  // Fails if another run was faster, in which case its result is just as good.
  await rename(partial, target).catch(() => rm(partial, { recursive: true }));
  return binary;
}
