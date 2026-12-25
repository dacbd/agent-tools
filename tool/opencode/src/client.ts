import { type AbortableClient, ToolError } from '@agent-tools/core';
import type { OpencodeClient } from '@opencode-ai/sdk/v2/client';

const REQUEST_TIMEOUT_MS = 30_000;

export interface CallOptions {
  signal: AbortSignal;
  throwOnError: false;
}

/** What every method of the SDK resolves to when it is told not to throw. */
interface SdkResult<T> {
  data?: T | undefined;
  error?: unknown;
  response?: Response | undefined;
}

type SdkCall<T> = (sdk: OpencodeClient, options: CallOptions) => Promise<SdkResult<T>>;

/** Runs calls of the official client, turning their failures into errors an agent can act on. */
export class OpencodeApi implements AbortableClient {
  readonly sdk: OpencodeClient;
  readonly signal: AbortSignal | undefined;

  constructor(sdk: OpencodeClient, signal?: AbortSignal) {
    this.sdk = sdk;
    this.signal = signal;
  }

  /** The same client, with every request tied to `signal`. */
  withSignal(signal: AbortSignal | undefined): this {
    return new OpencodeApi(this.sdk, signal) as this;
  }

  /** A signal that aborts when the agent run does, or after some time. */
  timeout(milliseconds: number): AbortSignal {
    const timeout = AbortSignal.timeout(milliseconds);
    return this.signal ? AbortSignal.any([this.signal, timeout]) : timeout;
  }

  async call<T>(request: SdkCall<T>, signal?: AbortSignal): Promise<T> {
    return (await this.callWithHeaders(request, signal)).data;
  }

  async callWithHeaders<T>(
    request: SdkCall<T>,
    signal = this.timeout(REQUEST_TIMEOUT_MS),
  ): Promise<{ data: T; headers: Headers }> {
    const { data, error, response } = await request(this.sdk, { signal, throwOnError: false });
    if (!response) throw error instanceof Error ? error : new Error('The request failed', { cause: error });
    if (!response.ok) throw errorFromResponse(response.status, error);
    return { data: data as T, headers: response.headers };
  }
}

function errorFromResponse(code: number, body: unknown): ToolError {
  if (code === 401) {
    return new ToolError({
      code,
      reason: 'Unauthorized',
      message: 'The opencode server rejected the username or password',
    });
  }
  const error = (typeof body === 'object' && body !== null ? body : {}) as {
    name?: string;
    _tag?: string;
    message?: string;
    data?: { message?: string; ref?: string };
  };
  const text = typeof body === 'string' ? body.trim().slice(0, 500) : '';
  const message = error.data?.message || error.message || text || `The server returned HTTP ${code}`;
  return new ToolError({
    code,
    reason: error.name || error._tag || `HTTP${code}`,
    message: error.data?.ref ? `${message} (${error.data.ref})` : message,
  });
}
