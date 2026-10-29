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
  // Treat newlines as command separators (same class as `;`).
  const normalized = line.replace(/\r\n|\r|\n/g, ';');
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!;
    if (quote !== undefined) {
      if (ch === quote) quote = undefined;
      current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ';' || ch === '|') {
      if (ch === '|' && normalized[i + 1] === '|') {
        if (current.trim().length > 0) parts.push(current.trim());
        current = '';
        i++;
      } else {
        if (current.trim().length > 0) parts.push(current.trim());
        current = '';
      }
    } else if (ch === '&') {
      if (normalized[i + 1] === '&') {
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
 * Unwraps subshell runners (sh, bash, zsh, cmd, pwsh) or env/sudo/nohup wrappers to reveal the inner command.
 */
export function unwrapSubshell(tokens: string[]): string[] {
  if (tokens.length === 0) return tokens;
  const exe = normalizeExecutable(tokens[0]!);

  if (['sh', 'bash', 'zsh', 'dash'].includes(exe)) {
    // -c / -lc / -ec / -xc / combinations like -xc
    const cIndex = tokens.findIndex(
      (t, i) => i > 0 && (t === '-c' || t === '-lc' || t === '-ec' || t === '-xc' || /^-[a-z]*c[a-z]*$/i.test(t)),
    );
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

  if (exe === 'pwsh' || exe === 'powershell') {
    const cIndex = tokens.findIndex(
      (t, i) => i > 0 && (/^[/-][Cc]$/.test(t) || /^[/-]Command$/i.test(t) || t === '-c'),
    );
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

  if (['sudo', 'nohup', 'time', 'nice', 'exec', 'command'].includes(exe)) {
    let i = 1;
    while (i < tokens.length && tokens[i]!.startsWith('-')) i++;
    if (i < tokens.length) return tokens.slice(i);
  }

  if (exe === 'xargs') {
    let i = 1;
    while (i < tokens.length && tokens[i]!.startsWith('-')) {
      // common short options that take a value: -n -P -s -I -J -a
      const t = tokens[i]!;
      if (/^-[nPsIJa]$/.test(t) || t === '--max-args' || t === '--max-procs' || t === '--arg-file') {
        i += 2;
      } else {
        i++;
      }
    }
    if (i < tokens.length) return tokens.slice(i);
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
    // Command substitution / backticks: extract inner text as additional leaves.
    for (const inner of extractSubstitutions(part)) {
      result.push(...extractLeafCommands(inner));
    }

    const rawTokens = splitCommand(part);
    if (rawTokens.length === 0) continue;

    const unwrapped = unwrapSubshell(rawTokens);
    const changed =
      unwrapped.length !== rawTokens.length ||
      unwrapped.some((t, i) => t !== rawTokens[i]);
    if (changed) {
      if (unwrapped.length === 1) {
        result.push(...extractLeafCommands(unwrapped[0]!));
      } else {
        // env/sudo left a token list — rejoin and recurse so nested sh -c unwraps.
        result.push(...extractLeafCommands(unwrapped.map(quoteArg).join(' ')));
      }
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

/** Pulls contents of `$(...)` and `` `...` `` outside quotes. */
export function extractSubstitutions(line: string): string[] {
  const found: string[] = [];
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote !== undefined) {
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '$' && line[i + 1] === '(') {
      let depth = 1;
      let j = i + 2;
      while (j < line.length && depth > 0) {
        if (line[j] === '(') depth++;
        else if (line[j] === ')') depth--;
        j++;
      }
      found.push(line.slice(i + 2, j - 1));
      i = j - 1;
    } else if (ch === '`') {
      let j = i + 1;
      while (j < line.length && line[j] !== '`') j++;
      found.push(line.slice(i + 1, j));
      i = j;
    }
  }
  return found.filter((s) => s.trim().length > 0);
}

