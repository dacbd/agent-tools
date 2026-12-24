import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

const CACHE = join(import.meta.dirname, '../../../.cache');

/** The current platform the way Go projects name their release files, e.g. "linux-amd64". */
export const platform = `${process.platform}-${process.arch === 'x64' ? 'amd64' : process.arch}`;

export function cachePath(path: string): string {
  return join(CACHE, path);
}

/**
 * Downloads a file unless it is in the cache already, and returns its path.
 * `checksum` is the expected SHA-256 or SHA-512 in hexadecimal.
 */
export async function download(url: string, checksum: string | undefined, path: string): Promise<string> {
  const target = cachePath(path);
  if (existsSync(target)) return target;
  if (!checksum) throw new Error(`${basename(path)} is not available for ${platform}`);

  console.log(`Downloading ${url}`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Downloading ${url} failed with HTTP ${response.status}`);
  const content = Buffer.from(await response.arrayBuffer());
  const algorithm = checksum.length === 128 ? 'sha512' : 'sha256';
  if (createHash(algorithm).update(content).digest('hex') !== checksum) {
    throw new Error(`${url} does not match its checksum`);
  }

  // Renamed into place, so an interrupted run does not leave half a file.
  await mkdir(dirname(target), { recursive: true });
  const partial = `${target}.${randomUUID()}`;
  await writeFile(partial, content, { mode: 0o755 });
  await rename(partial, target);
  return target;
}
