import { describe, expect, it } from 'vitest';
import { checkRepo, isSameRemote } from '../../src/remote.js';

describe('checkRepo', () => {
  it.each(['dacbd/toolboxes', 'dacbd/.github', 'group/sub-group/my.project_1'])('accepts %s', (repo) => {
    expect(() => checkRepo(repo)).not.toThrow();
  });

  it.each([
    '',
    'toolboxes',
    '/toolboxes',
    'dacbd/',
    'dacbd/..',
    '../toolboxes',
    'dacbd//toolboxes',
    '--upload-pack=x/y',
    'dacbd/tool boxes',
    'dacbd/toolboxes.git',
    'https://github.com/dacbd/toolboxes',
  ])('refuses "%s"', (repo) => {
    expect(() => checkRepo(repo)).toThrow(/Invalid repository/);
  });
});

describe('isSameRemote', () => {
  const url = 'https://github.com/dacbd/toolboxes.git';
  it.each([
    'https://github.com/dacbd/toolboxes',
    'https://user:token@github.com/Dacbd/Toolboxes.git/',
    'git@github.com:dacbd/toolboxes.git',
    'github.com:dacbd/toolboxes',
    'ssh://git@github.com:22/dacbd/toolboxes.git',
  ])('matches %s', (other) => {
    expect(isSameRemote(url, other)).toBe(true);
  });

  it.each([
    'https://github.com/other/toolboxes.git',
    'https://gitlab.com/dacbd/toolboxes.git',
    'git@github.com:dacbd/toolboxes-2.git',
    '/srv/github.com/dacbd/toolboxes',
    '../toolboxes',
  ])('does not match %s', (other) => {
    expect(isSameRemote(url, other)).toBe(false);
  });
});
