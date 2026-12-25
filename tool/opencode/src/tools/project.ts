import { badRequest, ToolError } from '@agent-tools/core';
import { defineTool, directory, file, ToolMode, z } from '../define.js';
import { date, presentDiffs } from '../present.js';
import { checkDirectory } from '../project.js';
import { getStatuses, isBusy } from '../session.js';

export const list = defineTool({
  mode: ToolMode.ReadOnly,
  description:
    'List the projects that were opened on the opencode server before. Coding agents can be started in any of them, and in any other directory on the server.',
  input: z.object({}),
  async run(_, { client }) {
    const projects = await client.call((sdk, options) => sdk.project.list({}, options));
    return {
      projects: projects
        // Stands for all directories that are not in a Git repository.
        .filter(({ id }) => id !== 'global')
        .sort((a, b) => b.time.updated - a.time.updated)
        .map(({ worktree, name, sandboxes, time }) => ({
          directory: worktree,
          ...(name && { name }),
          // Worktrees and other clones of the same repository.
          ...(sandboxes.length > 0 && { otherDirectories: sandboxes }),
          lastOpenedAt: date(time.updated),
        })),
    };
  },
});

export const diff = defineTool({
  mode: ToolMode.ReadOnly,
  advanced: true,
  description:
    'Show the changes in the working tree of a project, whoever made them. Use opencode_session_diff for what one session changed.',
  input: z.object({
    directory,
    comparedTo: z
      .enum(['last_commit', 'default_branch'])
      .default('last_commit')
      .describe('"default_branch" includes the commits made since the current branch was split off from it'),
    file,
  }),
  async run({ directory: path, comparedTo, file }, { client }) {
    const directory = await checkDirectory(client, path);
    const { branch, default_branch: defaultBranch } = await client.call((sdk, options) =>
      sdk.vcs.get({ directory }, options),
    );
    if (!branch) throw badRequest(`"${directory}" is not in a Git repository with a branch checked out`);
    const mode = comparedTo === 'last_commit' ? 'git' : 'branch';
    const diffs = await client.call((sdk, options) => sdk.vcs.diff({ directory, mode }, options));
    return { branch, defaultBranch, files: presentDiffs(diffs, file) };
  },
});

export const agents = defineTool({
  mode: ToolMode.ReadOnly,
  advanced: true,
  description:
    'List the agents a project offers, such as "build" for making changes and "plan" for planning.',
  input: z.object({ directory }),
  async run({ directory: path }, { client }) {
    const directory = await checkDirectory(client, path);
    const agents = await client.call((sdk, options) => sdk.app.agents({ directory }, options));
    return {
      agents: agents
        .filter(({ hidden, mode }) => !hidden && mode !== 'subagent')
        .map(({ name, description, model }) => ({
          name,
          description,
          ...(model && { model: `${model.providerID}/${model.modelID}` }),
        })),
    };
  },
});

export const models = defineTool({
  mode: ToolMode.ReadOnly,
  advanced: true,
  description: 'List the models that sessions in a project can use.',
  input: z.object({
    directory,
    search: z.string().optional().describe('Only models with this text in their ID or name'),
  }),
  async run({ directory: path, search = '' }, { client }) {
    const directory = await checkDirectory(client, path);
    // Providers come with their API keys, so only pass on what is picked here.
    const { providers, default: defaults } = await client.call((sdk, options) =>
      sdk.config.providers({ directory }, options),
    );
    const models = providers.flatMap((provider) =>
      Object.entries(provider.models).map(([id, { name, status, limit }]) => ({
        model: `${provider.id}/${id}`,
        name,
        contextTokens: limit.context,
        ...(status !== 'active' && { status }),
        ...(defaults[provider.id] === id && { defaultOfProvider: true }),
      })),
    );
    const text = search.toLowerCase();
    const matches = models.filter(({ model, name }) => `${model} ${name}`.toLowerCase().includes(text));
    return {
      models: matches.slice(0, 100),
      ...(matches.length > 100 && { note: `${matches.length - 100} more. Use search to narrow it down.` }),
    };
  },
});

export const commands = defineTool({
  mode: ToolMode.ReadOnly,
  advanced: true,
  description: 'List the slash commands and skills of a project, which a prompt can run with "command".',
  input: z.object({ directory }),
  async run({ directory: path }, { client }) {
    const directory = await checkDirectory(client, path);
    const commands = await client.call((sdk, options) => sdk.command.list({ directory }, options));
    return {
      commands: commands.map(({ name, description, source, agent, hints }) => ({
        name,
        description,
        source,
        ...(agent && { agent }),
        ...(hints.length > 0 && { arguments: hints }),
      })),
    };
  },
});

export const removeWorktree = defineTool({
  mode: ToolMode.Destructive,
  advanced: true,
  description:
    'Remove a Git worktree that opencode created, along with its branch. Changes that were not merged or pushed are lost.',
  input: z.object({
    directory: z.string().min(1).describe('Directory of the worktree, as returned when it was created'),
  }),
  async run({ directory: path }, { client }) {
    const directory = await checkDirectory(client, path);
    const project = await client.call((sdk, options) => sdk.project.current({ directory }, options));
    // opencode deletes whatever directory it is given. Other clones of the repository are listed
    // with the worktrees, so also check that this one is where opencode puts its own.
    const own = directory.replaceAll('\\', '/').includes(`/worktree/${project.id}/`);
    if (!own || !project.sandboxes.includes(directory)) {
      throw badRequest(`"${directory}" is not a worktree that opencode created`);
    }
    const busy = Object.entries(await getStatuses(client, directory)).filter(([, status]) => isBusy(status));
    if (busy.length > 0) {
      throw new ToolError({
        reason: 'Conflict',
        message: `Sessions are still working in it: ${busy.map(([id]) => id).join(', ')}`,
        hint: 'Wait for them or abort them first',
      });
    }
    await client.call((sdk, options) =>
      sdk.worktree.remove({ directory: project.worktree, worktreeRemoveInput: { directory } }, options),
    );
    return { removed: directory };
  },
});
