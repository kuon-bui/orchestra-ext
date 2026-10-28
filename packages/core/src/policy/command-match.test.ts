import { describe, expect, it } from 'vitest';
import { commandLineOf, hasShellSyntax, matchesCommand, splitCommand } from './command-match.ts';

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

describe('hasShellSyntax', () => {
  it('detects compound operators, pipes, redirections, substitutions, and grouping', () => {
    expect(hasShellSyntax('npm test && rm -rf /')).toBe(true);
    expect(hasShellSyntax('npm test || true')).toBe(true);
    expect(hasShellSyntax('npm test; echo done')).toBe(true);
    expect(hasShellSyntax('cat file | grep error')).toBe(true);
    expect(hasShellSyntax('npm test &')).toBe(true);
    expect(hasShellSyntax('echo foo > out.txt')).toBe(true);
    expect(hasShellSyntax('cat < in.txt')).toBe(true);
    expect(hasShellSyntax('echo `whoami`')).toBe(true);
    expect(hasShellSyntax('echo $(whoami)')).toBe(true);
    expect(hasShellSyntax('(cd dir && npm test)')).toBe(true);
    expect(hasShellSyntax('echo line1\necho line2')).toBe(true);
    expect(hasShellSyntax('echo line1\recho line2')).toBe(true);
  });

  it('returns false for plain commands, arguments, and safe quotes', () => {
    expect(hasShellSyntax('npm test')).toBe(false);
    expect(hasShellSyntax('node script.mjs "arg one"')).toBe(false);
    expect(hasShellSyntax("git commit -m 'clean fix'")).toBe(false);
    expect(hasShellSyntax('pytest -k test_math --verbose')).toBe(false);
  });
});

