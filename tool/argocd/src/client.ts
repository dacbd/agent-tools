import { type AbortableClient, badRequest, segment, ToolError } from '@agent-tools/core';

const REQUEST_TIMEOUT_MS = 60_000;

export interface Connection {
  /** Without a slash at the end. */
  url: string;
  token: string;
  fetch: typeof globalThis.fetch;
}

type QueryValue = string | number | boolean | undefined;

export interface RequestOptions {
  query?: Record<string, QueryValue | string[]>;
  body?: unknown;
}

/** gRPC status codes, which Argo CD uses in its errors, by number. */
const GRPC_REASONS = [
  'OK',
  'Canceled',
  'Unknown',
  'InvalidArgument',
  'DeadlineExceeded',
  'NotFound',
  'AlreadyExists',
  'PermissionDenied',
  'ResourceExhausted',
  'FailedPrecondition',
  'Aborted',
  'OutOfRange',
  'Unimplemented',
  'Internal',
  'Unavailable',
  'DataLoss',
  'Unauthenticated',
];

/** Makes requests to the Argo CD API. */
export class ArgocdClient implements AbortableClient {
  readonly #connection: Connection;
  readonly #signal: AbortSignal | undefined;

  constructor(connection: Connection, signal?: AbortSignal) {
    this.#connection = connection;
    this.#signal = signal;
  }

  /** The same client, with every request tied to `signal`. */
  withSignal(signal: AbortSignal | undefined): this {
    return new ArgocdClient(this.#connection, signal) as this;
  }

  get<T>(path: string, query?: RequestOptions['query']): Promise<T> {
    return this.request<T>('GET', path, { query });
  }

  async request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    return parseJson<T>(await this.#send(method, path, options), this.#connection.url);
  }

  /** Reads an endpoint that answers with a stream of messages, up to its end. */
  async stream<T>(path: string, query: RequestOptions['query']): Promise<T[]> {
    const text = await this.#send('GET', path, { query });
    const messages: T[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      const { result, error } = parseJson<StreamMessage<T>>(line, this.#connection.url);
      // The response has started by the time this fails, so its status is still 200.
      if (error) {
        throw new ToolError({
          reason: reasonOf(error.grpc_code ?? error.code),
          message: error.message ?? 'The server stopped responding',
        });
      }
      if (result) messages.push(result);
    }
    return messages;
  }

  async #send(method: string, path: string, { query = {}, body }: RequestOptions): Promise<string> {
    const { url, token, fetch } = this.#connection;
    const target = new URL(url + path);
    for (const [name, value] of Object.entries(query)) {
      if (value === undefined) continue;
      for (const each of Array.isArray(value) ? value : [value])
        target.searchParams.append(name, String(each));
    }
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const response = await fetch(target, {
      method,
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        // Argo CD insists on this for every write, with or without a body.
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      // Following one could turn a write into a read, or take the token elsewhere.
      redirect: 'manual',
      signal: this.#signal ? AbortSignal.any([this.#signal, timeout]) : timeout,
    });
    if (response.status >= 300 && response.status < 400) {
      throw new ToolError({
        code: response.status,
        reason: 'Redirected',
        message: `${url} redirects to ${response.headers.get('location')}`,
        hint: 'The url these tools were set up with is probably wrong. This cannot be fixed with a tool',
      });
    }
    const text = await response.text();
    if (!response.ok) throw errorFromResponse(response.status, text, path);
    return text;
  }
}

interface StreamMessage<T> {
  result?: T;
  error?: { message?: string; code?: number; grpc_code?: number };
}

function parseJson<T>(text: string, url: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    // Argo CD serves its web page for any path it does not know, and proxies like to show a login.
    throw new ToolError({
      reason: 'UnexpectedResponse',
      message: `${url} did not answer with JSON`,
      hint: 'It may not be the address of an Argo CD server. This cannot be fixed with a tool',
    });
  }
}

function errorFromResponse(status: number, body: string, path: string): ToolError {
  let error: { code?: number; message?: string; error?: string } = {};
  try {
    error = JSON.parse(body) ?? {};
  } catch {
    // Proxies in front of Argo CD may answer with plain text or HTML.
  }
  const message = error.message || error.error || body.trim().slice(0, 500) || `HTTP ${status}`;
  const hint = hintFor(status, message, path);
  return new ToolError({
    code: status,
    reason: error.code === undefined ? `HTTP${status}` : reasonOf(error.code),
    message,
    ...(hint && { hint }),
  });
}

function reasonOf(code: number | undefined): string {
  return GRPC_REASONS[code ?? 2] ?? 'Unknown';
}

/** Explains the errors that are easy to misunderstand. */
function hintFor(status: number, message: string, path: string): string | undefined {
  if (status === 403 && /^\/api\/v1\/applications\/./.test(path) && message === 'permission denied') {
    return 'Argo CD also gives this answer when the application does not exist. Check its name with argocd_app_list';
  }
  if (message.includes('auto-sync')) {
    return 'This is only possible after turning off automated syncing for the application';
  }
  if (message.includes('another operation is already in progress')) {
    return 'Wait for it to finish with argocd_app_wait';
  }
  return undefined;
}

export function appPath(name: string, ...rest: string[]): string {
  return ['/api/v1/applications', segment('application name', name), ...rest].join('/');
}

/** The path of a repository, whose name is a whole URL. */
export function repoPath(url: string, ...rest: string[]): string {
  const encoded = encodeURIComponent(url);
  if (encoded === '' || encoded === '.' || encoded === '..') throw badRequest(`Invalid repository "${url}"`);
  return ['/api/v1/repositories', encoded, ...rest].join('/');
}
