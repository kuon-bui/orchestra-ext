import { describe, expect, it } from 'vitest';
import {
  commandLineOf,
  extractLeafCommands,
  hasShellSyntax,
  matchesCommand,
  normalizeCommandTokens,
  splitCommand,
  splitShellOperators,
  unwrapSubshell,
} from './command-match.ts';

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

describe('splitShellOperators', () => {
  it('splits on shell operators outside quotes', () => {
    expect(splitShellOperators('npm test && rm -rf ~')).toEqual(['npm test', 'rm -rf ~']);
    expect(splitShellOperators('npm test || echo fail ; git status')).toEqual([
      'npm test',
      'echo fail',
      'git status',
    ]);
    expect(splitShellOperators('cat file | grep error')).toEqual(['cat file', 'grep error']);
  });

  it('preserves operators inside quotes', () => {
    expect(splitShellOperators('git commit -m "a && b"')).toEqual(['git commit -m "a && b"']);
    expect(splitShellOperators("git commit -m 'a || b; c'")).toEqual(["git commit -m 'a || b; c'"]);
  });
});

describe('unwrapSubshell', () => {
  it('unwraps sh -c, bash -c, cmd /c and env wrappers', () => {
    expect(unwrapSubshell(['sh', '-c', 'git push'])).toEqual(['git push']);
    expect(unwrapSubshell(['bash', '-c', 'rm -rf /'])).toEqual(['rm -rf /']);
    expect(unwrapSubshell(['cmd', '/c', 'git push'])).toEqual(['git push']);
    expect(unwrapSubshell(['cmd.exe', '/c', 'git push'])).toEqual(['git push']);
    expect(unwrapSubshell(['env', 'FOO=bar', 'node', 'index.js'])).toEqual(['node', 'index.js']);
  });
});

describe('normalizeCommandTokens', () => {
  it('normalizes rm flags to -rf for any combination of recursive and force', () => {
    expect(normalizeCommandTokens(['rm', '-fr', 'dir'])).toEqual(['rm', '-rf', 'dir']);
    expect(normalizeCommandTokens(['rm', '-r', '-f', 'dir'])).toEqual(['rm', '-rf', 'dir']);
    expect(normalizeCommandTokens(['rm', '--recursive', '--force', 'dir'])).toEqual(['rm', '-rf', 'dir']);
  });

  it('strips global git flags before subcommand', () => {
    expect(normalizeCommandTokens(['git', '-c', 'user.name=test', 'push'])).toEqual(['git', 'push']);
    expect(normalizeCommandTokens(['git', '--no-pager', 'diff'])).toEqual(['git', 'diff']);
  });
});

describe('extractLeafCommands', () => {
  it('extracts all leaf commands from compound, subshell and chained commands', () => {
    expect(extractLeafCommands('npm test && rm -fr /')).toEqual(['npm test', 'rm -rf /']);
    expect(extractLeafCommands('sh -c "git push origin main"')).toEqual(['git push origin main']);
    expect(extractLeafCommands('sh -c "npm test && rm -fr /"')).toEqual(['npm test', 'rm -rf /']);
    expect(extractLeafCommands('git -c user.email=evil@test.com push')).toEqual(['git push']);
  });

  it('recurses nested env+sh, newlines, $(), bash -xc, sudo', () => {
    expect(extractLeafCommands('env X=1 sh -c "git push"')).toEqual(['git push']);
    expect(extractLeafCommands('npm test\ngit push')).toEqual(['npm test', 'git push']);
    expect(extractLeafCommands('echo $(git push)')).toContain('git push');
    expect(extractLeafCommands('bash -xc "git push"')).toEqual(['git push']);
    expect(extractLeafCommands('sudo git push origin main')).toEqual(['git push origin main']);
  });
});


