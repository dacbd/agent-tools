import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { download, freePort, ProcessGroup, platform, until } from '@agent-tools/test-cluster';
import { connect } from '../helpers.js';
import { startModel } from './model.js';

const run = promisify(execFile);

const VERSION = '2.6.7';
const SHA512: Record<string, string> = {
  'darwin-amd64':
    '728d091c0f9667e0beff40d8e24b75e51e7e21508e3d62c964efe794e79fe0dc68282eb0eeaecb8eaf58ca44e941f3768dcb0d4cb51ac63175becfa2dfe6400a',
  'darwin-arm64':
    '9a0014c695fb995a50472314684170dbf6d923a1a2552af9e9a082112849187441f806081bd6d9863ffebf85422130a505b5152b1bbc3d5d50e85dad58062d1f',
  'linux-amd64':
    'e297e99b4aa662eac53d625edf47affe1c3a053b9bd2681d2e4060aae913b10c703a1fc3205d1eac9b01d2649b4fa5523094bc8bf6721e530e41502f49f6ef44',
  'linux-arm64':
    '028ac74bf02360c39edbc248fc458156934b7fb79048ca54f2c19ff2b2bc484362c6d88a1ad6313d119dc0fbcd515b727fee6db95822c2698e8997624b82b552',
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
      model: 'scripted/scripted',
      experimental: {
        // Leaves out the free models that opencode offers to everyone.
        policies: [
          { action: 'provider.use', resource: '*', effect: 'deny' },
          { action: 'provider.use', resource: 'scripted', effect: 'allow' },
        ],
      },
      providers: {
        scripted: {
          name: 'Scripted',
          package: '@opencode-ai/ai/providers/openai-compatible',
          settings: { baseURL: model.url, apiKey: 'model-secret' },
          models: {
            scripted: {
              name: 'Scripted',
              capabilities: { tools: true, input: ['text'], output: ['text'] },
              limit: { context: 100_000, output: 8_000 },
            },
          },
        },
      },
    };
    const configFile = join(directory, 'opencode.json');
    await writeFile(configFile, JSON.stringify(config));
    const env = {
      // Its own home, so that it finds no accounts or settings of whoever runs the tests.
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
      OPENCODE_SERVER_PASSWORD: password,
      OPENCODE_CONFIG: configFile,
      OPENCODE_DISABLE_MODELS_FETCH: 'true',
      OPENCODE_DISABLE_AUTOUPDATE: 'true',
    };
    // Also its own working directory, because it opens that as a project.
    processes.start(binary, ['serve', '--hostname', '127.0.0.1', '--port', String(port)], env, home);

    const url = `http://127.0.0.1:${port}`;
    const client = connect(url, password);
    await until('opencode is ready', processes, () =>
      client.server.info({ signal: AbortSignal.timeout(1_000) }),
    );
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
  const name = `cli-${process.platform}-${process.arch}`;
  const archive = await download(
    `https://registry.npmjs.org/@opencode/${name}/-/${name}-${VERSION}.tgz`,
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
