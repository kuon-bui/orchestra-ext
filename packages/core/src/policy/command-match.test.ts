import { describe, expect, it } from 'vitest';
import { commandLineOf, matchesCommand, splitCommand } from './command-match.ts';

describe('splitCommand', () => {
  it('splits on whitespace and honours quotes', () => {
    expect(splitCommand('git  commit -m "a b" \'c d\'')).toEqual(['git', 'commit', '-m', 'a b', 'c d']);
  });

  it('keeps backslashes (Windows paths) and tolerates an unterminated quote', () => {
    expect(splitCommand(String.raw`C:\tools\x.exe "a b`)).toEqual([String.raw`C:\tools\x.exe`, 'a b']);
  });

  it('returns nothing for blank input', () => {
    expect(splitCommand('   ')).toEqual([]);
  });
});

describe('commandLineOf', () => {
  it('joins command and args, quoting args with spaces', () => {
    expect(commandLineOf('npm', ['run', 'test:unit', 'a b'])).toBe('npm run test:unit "a b"');
  });

  it('reduces an absolute executable path to its lower-case name without extension', () => {
    expect(commandLineOf(String.raw`C:\Program Files\Git\bin\GIT.EXE`, ['push'])).toBe('git push');
    expect(commandLineOf('/usr/bin/git', ['push'])).toBe('git push');
  });
});

describe('matchesCommand', () => {
  it('lets * span several arguments and path separators', () => {
    expect(matchesCommand('npm run *', 'npm run test')).toBe(true);
    expect(matchesCommand('npm run *', 'npm run test -- --grep a/b')).toBe(true);
    expect(matchesCommand('git diff *', 'git diff src/a.ts src/b.ts')).toBe(true);
  });

  it('does not match a different command or a longer first word', () => {
    expect(matchesCommand('npm run *', 'npm install left-pad')).toBe(false);
    expect(matchesCommand('git diff *', 'git difftool')).toBe(false);
    expect(matchesCommand('curl *', 'curlx http://x')).toBe(false);
  });

  it('lets a trailing " *" also match the bare command', () => {
    expect(matchesCommand('git push *', 'git push')).toBe(true);
    expect(matchesCommand('git push *', 'git pushx')).toBe(false);
  });

  it('matches exactly without a wildcard', () => {
    expect(matchesCommand('git status', 'git status')).toBe(true);
    expect(matchesCommand('git status', 'git status -s')).toBe(false);
  });

  it('ignores the directory and extension of an absolute executable', () => {
    const line = String.raw`"C:\Program Files\Git\bin\git.exe" push origin main`;
    expect(matchesCommand('git push *', line)).toBe(true);
    expect(matchesCommand('git push *', '/usr/bin/git push')).toBe(true);
  });

  it('treats other glob syntax literally', () => {
    expect(matchesCommand('echo {a,b}', 'echo a')).toBe(false);
    expect(matchesCommand('echo {a,b}', 'echo {a,b}')).toBe(true);
    expect(matchesCommand('!git *', 'git status')).toBe(false);
    expect(matchesCommand('echo @(a|b)', 'echo a')).toBe(false);
  });
});
