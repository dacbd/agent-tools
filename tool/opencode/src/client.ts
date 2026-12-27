import { setTimeout as sleep } from 'node:timers/promises';
import { type AbortableClient, ToolError } from '@agent-tools/core';
import { ClientError, type OpenCodeClient } from '@opencode/client';

const REQUEST_TIMEOUT_MS = 30_000;
const RETRY_MS = 2_000;

export interface CallOptions {
  signal: AbortSignal;
}

type ClientCall<T> = (client: OpenCodeClient, options: CallOptions) => Promise<T>;

/** Runs calls of the official client, turning their failures into errors an agent can act on. */
export class OpencodeApi implements AbortableClient {
  readonly client: OpenCodeClient;
  readonly signal: AbortSignal | undefined;
  readonly #patienceMs: number;

  /** `patienceMs` is how long calls are repeated while the server is unavailable, such as during a restart. */
  constructor(client: OpenCodeClient, signal?: AbortSignal, patienceMs = 0) {
    this.client = client;
    this.signal = signal;
    this.#patienceMs = patienceMs;
  }

  /** The same client, with every request tied to `signal`. */
  withSignal(signal: AbortSignal | undefined): this {
    return new OpencodeApi(this.client, signal, this.#patienceMs) as this;
  }

  /** The call has to be safe to repeat. */
  async call<T>(request: ClientCall<T>): Promise<T> {
    const deadline = Date.now() + this.#patienceMs;
    while (true) {
      try {
        return await this.callOnce(request);
      } catch (error) {
        const unavailable = error instanceof ToolError && error.details.reason === 'Unavailable';
        if (!unavailable || Date.now() >= deadline) throw error;
      }
      await this.pause(RETRY_MS);
    }
  }

  async callOnce<T>(request: ClientCall<T>): Promise<T> {
    this.signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const signal = this.signal ? AbortSignal.any([this.signal, timeout]) : timeout;
    try {
      return await request(this.client, { signal });
    } catch (error) {
      this.signal?.throwIfAborted();
      throw toToolError(error);
    }
  }

  async pause(milliseconds: number): Promise<void> {
    try {
      await sleep(milliseconds, undefined, { signal: this.signal });
    } catch (error) {
      // The reason the caller gave says more than that it was aborted.
      this.signal?.throwIfAborted();
      throw error;
    }
  }
}

function toToolError(error: unknown): unknown {
  if (error instanceof ClientError) {
    const cause = error.cause as
      | { status?: number; message?: string; cause?: { message?: string } }
      | undefined;
    const status = cause?.status;
    // A proxy in front of the server answers with these while it is away.
    if (error.reason === 'Transport' || (status !== undefined && status >= 502 && status <= 504)) {
      const detail = cause?.cause?.message ?? cause?.message ?? `HTTP ${status}`;
      return new ToolError({
        ...(status !== undefined && { code: status }),
        reason: 'Unavailable',
        message: `The opencode server did not answer: ${detail}`,
      });
    }
    return new ToolError({
      ...(status !== undefined && { code: status }),
      reason: error.reason,
      message: `The answer does not look like one of an opencode 2 server (${error.message})`,
    });
  }
  if (!(error instanceof Error) || !('_tag' in error)) return error;
  const reason = String(error._tag);
  if (reason === 'UnauthorizedError') {
    return new ToolError({
      code: 401,
      reason: 'Unauthorized',
      message: 'The opencode server rejected the username or password',
    });
  }
  // Some errors have their message in here instead.
  const { data } = error as { data?: { message?: string } };
  const message = error.message || data?.message || reason;
  return new ToolError({ ...(reason.endsWith('NotFoundError') && { code: 404 }), reason, message });
}
