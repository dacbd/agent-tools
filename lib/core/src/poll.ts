import { setTimeout as sleep } from 'node:timers/promises';

const INTERVAL_MS = 1_000;

/**
 * Calls `check` until it returns `done: true` or the time is up, then returns
 * the last value. Always checks at least once.
 */
export async function pollUntil<T extends { done: boolean }>(
  timeoutSeconds: number,
  signal: AbortSignal | undefined,
  check: () => Promise<T>,
): Promise<T> {
  const deadline = Date.now() + timeoutSeconds * 1_000;
  while (true) {
    const result = await check();
    const remaining = deadline - Date.now();
    if (result.done || remaining <= 0) return result;
    await sleep(Math.min(INTERVAL_MS, remaining), undefined, { signal });
  }
}
