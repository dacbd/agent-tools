/** Every tool resolves to one of these, so an agent always gets JSON back. */
export type ToolResult<T = unknown> = { ok: true; data: T } | { ok: false; error: ToolErrorDetails };

export interface ToolErrorDetails {
  /** HTTP status, when the failure came from the service. */
  code?: number;
  /** Machine-readable cause, such as `NotFound`, `Forbidden` or `Conflict`. */
  reason: string;
  message: string;
  /** What to try next, when there is something specific to suggest. */
  hint?: string;
}

/** A failure the agent should be told about. */
export class ToolError extends Error {
  readonly details: ToolErrorDetails;

  constructor(details: ToolErrorDetails) {
    super(details.message);
    this.name = 'ToolError';
    this.details = details;
  }
}

export function badRequest(message: string, hint?: string): ToolError {
  return new ToolError({ reason: 'BadRequest', message, ...(hint && { hint }) });
}

export function toErrorDetails(error: unknown): ToolErrorDetails {
  if (error instanceof ToolError) return error.details;
  if (error instanceof Error && error.name === 'TimeoutError') {
    return { reason: 'Timeout', message: 'The server did not respond in time' };
  }
  const message = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : '';
  return { reason: 'ClientError', message: `${message}${cause}` };
}
