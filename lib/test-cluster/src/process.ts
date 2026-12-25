import { type ChildProcess, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Processes that are stopped together, last one first.
 *
 * They do not inherit the environment. Kubernetes software looks for a cluster
 * to use in many places, among them KUBECONFIG, the home directory, and the
 * variables set in every pod. A test must never end up using one it finds there.
 */
export class ProcessGroup {
  readonly #children: ChildProcess[] = [];

  /** Arguments are either given as they are, or as flags that become `--name=value`. */
  start(
    command: string,
    args: string[] | Record<string, string>,
    env: Record<string, string> = {},
    cwd?: string,
  ): void {
    const list = Array.isArray(args)
      ? args
      : Object.entries(args).map(([name, value]) => `--${name}=${value}`);
    const child = spawn(command, list, {
      stdio: ['ignore', 'ignore', 'pipe'],
      cwd,
      env: { PATH: process.env.PATH, HOME: '/nonexistent', ...env },
    });
    let log = '';
    child.stderr?.on('data', (chunk) => {
      log = (log + chunk).slice(-4_000);
    });
    child.on('error', (error) => console.error(error));
    child.on('exit', (code) => {
      // Being asked to stop is not worth reporting.
      if (code && !child.killed) console.error(`${command} exited with code ${code}:\n${log}`);
    });
    this.#children.push(child);
  }

  assertRunning(): void {
    const exited = this.#children.find((child) => child.exitCode !== null);
    if (exited) throw new Error(`${exited.spawnfile} exited`);
  }

  async stop(): Promise<void> {
    for (const child of this.#children.splice(0).reverse()) await terminate(child);
  }
}

async function terminate(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  const forced = setTimeout(() => child.kill('SIGKILL'), 5_000);
  await exited;
  clearTimeout(forced);
}

/** Repeats `attempt` until it stops failing. */
export async function until<T>(what: string, processes: ProcessGroup, attempt: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 60_000;
  while (true) {
    try {
      return await attempt();
    } catch (error) {
      processes.assertRunning();
      if (Date.now() > deadline) throw new Error(`Timed out waiting until ${what}`, { cause: error });
      await sleep(200);
    }
  }
}

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (typeof address !== 'object' || !address) throw new Error('No free port');
  return address.port;
}
