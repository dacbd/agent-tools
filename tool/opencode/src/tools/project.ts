import { badRequest, ToolError } from '@agent-tools/core';
import { git } from '../command.js';
import { defineTool, directory, file, ToolMode, z } from '../define.js';
import { date, presentDiffs, presentModel } from '../present.js';
import {
  checkDirectory,
  removeWorktree as deleteWorktree,
  getLocation,
  waitUntilLoaded,
} from '../project.js';
import { getActive, getSession } from '../session.js';

export const list = defineTool({
  mode: ToolMode.ReadOnly,
  description:
    'List the projects that were opened on the opencode server before. Coding agents can be started in any of them, and in any other directory on the server.',
  input: z.object({}),
  async run(_, { client }) {
    const projects = await client.call((sdk, options) => sdk.project.list({}, options));
    const recent = projects.toSorted((a, b) => b.time.updated - a.time.updated);
    return {
      projects: await Promise.all(
        recent.map(async ({ id, canonical, name, vcs, time }) => {
          // Worktrees and other clones of the same repository.
          const all = vcs
            ? await client.call((sdk, options) => sdk.worktree.list({ projectID: id }, options))
            : [];
          const others = all.map(({ directory }) => directory).filter((directory) => directory !== canonical);
          return {
            directory: canonical,
            ...(name && { name }),
            ...(others.length > 0 && { otherDirectories: others }),
            lastOpenedAt: date(time.updated),
          };
        }),
      ),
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
    const location = { directory };
    await waitUntilLoaded(client, directory);
    const { data: vcs } = await client.call((sdk, options) => sdk.vcs.get({ location }, options));
    const { current: branch, default: defaultBranch } = vcs.branch;
    if (!branch) throw badRequest(`"${directory}" is not in a Git repository with a branch checked out`);
    const mode = comparedTo === 'last_commit' ? 'working' : 'branch';
    const request = { location, mode, context: 3, untracked: 'files' } as const;
    const { data } = await client.call((sdk, options) => sdk.vcs.diff(request, options));
    return { branch, defaultBranch, files: presentDiffs(data, file) };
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
    await waitUntilLoaded(client, directory);
    const location = { directory };
    const { data } = await client.call((sdk, options) => sdk.agent.list({ location }, options));
    return {
      agents: data
        .filter(({ hidden, mode }) => !hidden && mode !== 'subagent')
        .map(({ id, description, model }) => ({
          name: id,
          description,
          ...(model && { model: presentModel(model) }),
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
    await waitUntilLoaded(client, directory);
    const location = { directory };
    const [{ data }, { data: standard }] = await Promise.all([
      client.call((sdk, options) => sdk.model.list({ location }, options)),
      client.call((sdk, options) => sdk.model.default({ location }, options)),
    ]);
    // Models come with the API key of their provider, so only pass on what is picked here.
    const models = data
      .filter(({ enabled }) => enabled)
      .map((model) => ({
        model: presentModel(model),
        name: model.name,
        contextTokens: model.limit.context,
        ...(model.status !== 'active' && { status: model.status }),
        ...(standard && presentModel(standard) === presentModel(model) && { default: true }),
      }));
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
  description: 'List the slash commands of a project, which a prompt can run with "command".',
  input: z.object({ directory }),
  async run({ directory: path }, { client }) {
    const directory = await checkDirectory(client, path);
    await waitUntilLoaded(client, directory);
    const location = { directory };
    const { data } = await client.call((sdk, options) => sdk.command.list({ location }, options));
    return { commands: data.map(({ name, description }) => ({ name, description })) };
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
    const { project } = await getLocation(client, directory);
    const projectID = project.id;
    const worktrees = await client.call((sdk, options) => sdk.worktree.list({ projectID }, options));
    // Other clones of the repository are listed too, but were not made with a strategy. Worktrees that
    // someone made by hand may have one, so also check that this one is where opencode puts its own.
    const own = worktrees.some((worktree) => worktree.directory === directory && worktree.strategy);
    if (!own || !directory.replaceAll('\\', '/').includes('/opencode/worktree/')) {
      throw badRequest(`"${directory}" is not a worktree that opencode created`);
    }
    const sessions = await Promise.all([...(await getActive(client))].map((id) => getSession(client, id)));
    const busy = sessions.filter(({ location }) => location.directory === directory);
    if (busy.length > 0) {
      throw new ToolError({
        reason: 'Conflict',
        message: `Sessions are still working in it: ${busy.map(({ id }) => id).join(', ')}`,
        hint: 'Wait for them or abort them first',
      });
    }
    const branch = await git(client, directory, 'branch', '--show-current');
    await deleteWorktree(client, projectID, directory);
    // opencode leaves the branch. Any other branch than the one made for the worktree is not ours to delete.
    if (branch.startsWith('opencode/'))
      await git(client, project.canonical, 'branch', '--quiet', '-D', branch);
    return { removed: directory };
  },
});
