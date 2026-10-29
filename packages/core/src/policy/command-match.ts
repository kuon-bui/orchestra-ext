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

/**
 * Splits a command line on shell operators (`&&`, `||`, `;`, `|`, `&`) that occur outside of quotes.
 */
export function splitShellOperators(line: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote !== undefined) {
      if (ch === quote) quote = undefined;
      current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ';' || ch === '|') {
      if (ch === '|' && line[i + 1] === '|') {
        if (current.trim().length > 0) parts.push(current.trim());
        current = '';
        i++;
      } else {
        if (current.trim().length > 0) parts.push(current.trim());
        current = '';
      }
    } else if (ch === '&') {
      if (line[i + 1] === '&') {
        if (current.trim().length > 0) parts.push(current.trim());
        current = '';
        i++;
      } else {
        if (current.trim().length > 0) parts.push(current.trim());
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current.trim().length > 0) parts.push(current.trim());
  return parts;
}

/**
 * Unwraps subshell runners (sh, bash, zsh, cmd) or env wrappers to reveal the inner command string or tokens.
 */
export function unwrapSubshell(tokens: string[]): string[] {
  if (tokens.length === 0) return tokens;
  const exe = normalizeExecutable(tokens[0]!);

  if (['sh', 'bash', 'zsh', 'dash'].includes(exe)) {
    const cIndex = tokens.findIndex((t, i) => i > 0 && (t === '-c' || t === '-lc' || t === '-ec'));
    if (cIndex !== -1 && tokens[cIndex + 1] !== undefined) {
      return [tokens[cIndex + 1]!];
    }
  }

  if (exe === 'cmd') {
    const cIndex = tokens.findIndex((t, i) => i > 0 && /^[/-]c$/i.test(t));
    if (cIndex !== -1 && tokens[cIndex + 1] !== undefined) {
      return [tokens.slice(cIndex + 1).join(' ')];
    }
  }

  if (exe === 'env') {
    let i = 1;
    while (i < tokens.length) {
      const tok = tokens[i]!;
      if (tok === '-i' || tok === '--ignore-environment') {
        i++;
      } else if (tok === '-u' || tok === '--unset') {
        i += 2;
      } else if (tok.includes('=')) {
        i++;
      } else {
        break;
      }
    }
    if (i < tokens.length) {
      return tokens.slice(i);
    }
  }

  return tokens;
}

/**
 * Normalizes specific command flags (e.g. rm -fr -> rm -rf, stripping git global options before subcommands).
 */
export function normalizeCommandTokens(tokens: string[]): string[] {
  if (tokens.length === 0) return tokens;
  const exe = normalizeExecutable(tokens[0]!);

  if (exe === 'rm') {
    let hasR = false;
    let hasF = false;
    const remaining: string[] = [];

    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok === '--recursive') {
        hasR = true;
      } else if (tok === '--force') {
        hasF = true;
      } else if (tok.startsWith('-') && !tok.startsWith('--') && tok.length > 1) {
        let tokHasR = false;
        let tokHasF = false;
        let otherChars = '';
        for (let j = 1; j < tok.length; j++) {
          const ch = tok[j]!;
          if (ch === 'r' || ch === 'R') {
            tokHasR = true;
          } else if (ch === 'f' || ch === 'F') {
            tokHasF = true;
          } else {
            otherChars += ch;
          }
        }
        if (tokHasR) hasR = true;
        if (tokHasF) hasF = true;
        if (otherChars.length > 0) {
          remaining.push(`-${otherChars}`);
        }
      } else {
        remaining.push(tok);
      }
    }

    if (hasR && hasF) {
      return ['rm', '-rf', ...remaining];
    }
    return tokens;
  }

  if (exe === 'git') {
    let i = 1;
    while (i < tokens.length) {
      const tok = tokens[i]!;
      if (tok === '-c' || tok === '-C' || tok === '--git-dir' || tok === '--work-tree') {
        i += 2;
      } else if (
        tok === '--no-pager' ||
        tok.startsWith('-c') ||
        tok.startsWith('--git-dir=') ||
        tok.startsWith('--work-tree=')
      ) {
        i += 1;
      } else {
        break;
      }
    }
    if (i > 1 && i < tokens.length) {
      return ['git', ...tokens.slice(i)];
    }
  }

  return tokens;
}

/**
 * Recursively splits chained shell operators, unwraps subshells, normalizes command flags,
 * and returns canonical command strings for every leaf command.
 */
export function extractLeafCommands(line: string): string[] {
  const parts = splitShellOperators(line);
  const result: string[] = [];

  for (const part of parts) {
    const rawTokens = splitCommand(part);
    if (rawTokens.length === 0) continue;

    const unwrapped = unwrapSubshell(rawTokens);
    if (unwrapped.length === 1 && unwrapped[0] !== rawTokens[0]) {
      const subLeaves = extractLeafCommands(unwrapped[0]!);
      result.push(...subLeaves);
    } else {
      const normalized = normalizeCommandTokens(unwrapped);
      const [exe, ...rest] = normalized;
      if (exe !== undefined) {
        result.push(commandLineOf(exe, rest));
      }
    }
  }

  return result;
}

