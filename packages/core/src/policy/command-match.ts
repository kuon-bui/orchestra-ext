import path from 'node:path';
import picomatch from 'picomatch';

// `*` must span path separators and spaces, but picomatch stops it at `/`; both sides are rewritten
// with a character that cannot occur in a command line.
const SEP = '\u0001';
const MATCH_OPTIONS = { dot: true, nonegate: true, nocomment: true, nobrace: true, noext: true };
const EXECUTABLE_EXT = /\.(exe|cmd|bat|com)$/i;

/** Shell-like split for display and matching: whitespace separates, quotes group, backslashes are kept. */
export function splitCommand(line: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let started = false;
  let quote: '"' | "'" | undefined;
  for (const ch of line) {
    if (quote !== undefined) {
      if (ch === quote) quote = undefined;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) tokens.push(current);
      current = '';
      started = false;
    } else {
      current += ch;
      started = true;
    }
  }
  if (started) tokens.push(current);
  return tokens;
}

function normalizeExecutable(exe: string): string {
  // Only an absolute path is reduced to its name, so `./scripts/x.sh` stays distinct from `/tmp/x.sh`.
  const named = path.win32.isAbsolute(exe) || path.posix.isAbsolute(exe) ? exe.split(/[\\/]/).pop()! : exe;
  return named.replace(EXECUTABLE_EXT, '').toLowerCase();
}

const quoteArg = (arg: string): string => (arg === '' || /\s/.test(arg) ? `"${arg}"` : arg);

function join(tokens: string[]): string {
  const [exe, ...rest] = tokens;
  return exe === undefined ? '' : [normalizeExecutable(exe), ...rest.map(quoteArg)].join(' ');
}

/** The canonical command string policy rules are matched against. */
export function commandLineOf(command: string, args: readonly string[] = []): string {
  return join([command, ...args]);
}

export function normalizeCommandLine(line: string): string {
  return join(splitCommand(line));
}

const forMatching = (s: string): string => s.replace(/[\\/]/g, SEP);

/** Glob match of `pattern` (`npm run *`, `git diff *`) against a command line. */
export function matchesCommand(pattern: string, commandLine: string): boolean {
  const subject = forMatching(normalizeCommandLine(commandLine));
  const normalized = normalizeCommandLine(pattern);
  // `git push *` also covers a bare `git push`.
  const patterns = normalized.endsWith(' *') ? [normalized, normalized.slice(0, -2)] : [normalized];
  return patterns.some((p) => picomatch.isMatch(subject, forMatching(p), MATCH_OPTIONS));
}

// Operators, redirections, substitutions, grouping and line breaks of sh and cmd.exe.
const SHELL_SYNTAX = /[&|;<>()`$\r\n]/;

/**
 * True when a command line uses shell syntax beyond words and quotes (`&&`, `||`, `;`, `|`, `&`, `>`, `<`,
 * backticks, `$`, parentheses, line breaks): such a line runs more than its first command, so it never counts as
 * one listed command.
 */
export function hasShellSyntax(line: string): boolean {
  return SHELL_SYNTAX.test(line);
}
