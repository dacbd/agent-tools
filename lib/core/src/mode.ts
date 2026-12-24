/**
 * How much an agent is allowed to change. Each mode includes everything the
 * modes before it allow.
 */
export const ToolMode = {
  /** Look, don't touch. */
  ReadOnly: 'read_only',
  /** Operate what already exists, such as restarting or rolling back. */
  Operate: 'operate',
  /** Add new resources and update existing ones. */
  Create: 'create',
  /** Remove resources. */
  Destructive: 'destructive',
} as const;

export type ToolMode = (typeof ToolMode)[keyof typeof ToolMode];

const ORDER: readonly ToolMode[] = [
  ToolMode.ReadOnly,
  ToolMode.Operate,
  ToolMode.Create,
  ToolMode.Destructive,
];

/**
 * Checks a mode at runtime. Modes often come from environment variables or
 * config files, and a mistake there must not end up granting more access.
 */
export function assertToolMode(mode: unknown): asserts mode is ToolMode {
  if (!ORDER.includes(mode as ToolMode)) {
    throw new TypeError(`Invalid mode "${mode}". Use one of: ${ORDER.join(', ')}`);
  }
}

/** Whether a tool that needs `required` may be used by an agent in `granted`. */
export function modeAllows(granted: ToolMode, required: ToolMode): boolean {
  return ORDER.indexOf(granted) >= ORDER.indexOf(required);
}
