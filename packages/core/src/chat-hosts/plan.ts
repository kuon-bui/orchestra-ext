import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ErrorCodes, OrchestraError, type ChatHostFileChange, type ChatHostId } from '@orchestra/protocol';
import { HOST_FILES, ORCHESTRA_INSTRUCTIONS, ORCHESTRA_MCP_ENTRY } from './hosts.ts';

const BLOCK = /<!-- orchestra:begin -->[\s\S]*?<!-- orchestra:end -->/;

type FileJob = { path: string; hosts: ChatHostId[]; mcpKey?: string };

function sha256(content: string | null): string {
  return content === null ? '' : createHash('sha256').update(content, 'utf8').digest('hex');
}

function jobsFor(hosts: ChatHostId[]): FileJob[] {
  const jobs = new Map<string, FileJob>();
  const add = (rel: string, host: ChatHostId, mcpKey?: string) => {
    const job = jobs.get(rel) ?? { path: rel, hosts: [], ...(mcpKey ? { mcpKey } : {}) };
    if (!job.hosts.includes(host)) job.hosts.push(host);
    jobs.set(rel, job);
  };
  for (const host of hosts) {
    const files = Object.hasOwn(HOST_FILES, host) ? HOST_FILES[host] : undefined;
    if (!files) throw new OrchestraError(ErrorCodes.InvalidParams, `unknown chat host: ${String(host)}`);
    if (files.mcp) add(files.mcp.path, host, files.mcp.serversKey);
    for (const rel of files.instructions) add(rel, host);
  }
  return [...jobs.values()];
}

function readOrNull(file: string): string | null {
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

function mcpAfter(rel: string, before: string | null, key: string, disconnect: boolean): string | null {
  if (before === null) {
    if (disconnect) return null;
    return `${JSON.stringify({ [key]: { orchestra: ORCHESTRA_MCP_ENTRY } }, null, 2)}\n`;
  }
  let doc: unknown;
  try {
    doc = JSON.parse(before);
  } catch (err) {
    throw new OrchestraError(ErrorCodes.InvalidParams, `${rel} is not valid JSON: ${(err as Error).message}`);
  }
  const servers = (doc as Record<string, unknown> | null)?.[key];
  if (
    typeof doc !== 'object' ||
    doc === null ||
    Array.isArray(doc) ||
    (servers !== undefined && (typeof servers !== 'object' || servers === null || Array.isArray(servers)))
  ) {
    throw new OrchestraError(ErrorCodes.InvalidParams, `${rel}: expected an object with an object "${key}"`);
  }
  const current = (servers ?? {}) as Record<string, unknown>;
  if (disconnect) {
    if (!Object.hasOwn(current, 'orchestra')) return before;
    const rest = { ...current };
    delete rest['orchestra'];
    return `${JSON.stringify({ ...doc, [key]: rest }, null, 2)}\n`;
  }
  if (isDeepStrictEqual(current['orchestra'], ORCHESTRA_MCP_ENTRY)) return before;
  return `${JSON.stringify({ ...doc, [key]: { ...current, orchestra: ORCHESTRA_MCP_ENTRY } }, null, 2)}\n`;
}

function instructionsAfter(before: string | null, disconnect: boolean): string | null {
  if (before === null) return null;
  const eol = before.includes('\r\n') ? '\r\n' : '\n';
  const block = ORCHESTRA_INSTRUCTIONS.replace(/\n/g, eol);
  const match = BLOCK.exec(before);
  if (!disconnect) {
    if (match) {
      // Replace the marked block and the one line break that ends it.
      const end = match.index + match[0].length;
      const tail = before.startsWith(eol, end) ? end + eol.length : end;
      return before.slice(0, match.index) + block + before.slice(tail);
    }
    const trimmed = before.trimEnd();
    return trimmed ? `${trimmed}${eol}${eol}${block}` : block;
  }
  if (!match) return before;
  const head = before.slice(0, match.index).replace(/(\r?\n)+$/, '');
  const tail = before.slice(match.index + match[0].length).replace(/^(\r?\n)+/, '');
  if (head && tail) return `${head}${eol}${eol}${tail}`;
  if (head) return `${head}${eol}`;
  return tail;
}

/**
 * What connecting (or with `disconnect`, disconnecting) the given hosts would do to the project files under
 * `root`. Instruction blocks only go into files that exist; an MCP file is created for a selected host. Throws
 * `InvalidParams` on an unknown host or an MCP file that is not a JSON object.
 */
export function previewChatHosts(
  root: string,
  hosts: ChatHostId[],
  disconnect: boolean,
): ChatHostFileChange[] {
  const changes: ChatHostFileChange[] = [];
  for (const job of jobsFor(hosts)) {
    const before = readOrNull(path.join(root, ...job.path.split('/')));
    const after = job.mcpKey
      ? mcpAfter(job.path, before, job.mcpKey, disconnect)
      : instructionsAfter(before, disconnect);
    if (before === null && after === null) continue;
    changes.push({
      path: job.path,
      hosts: job.hosts,
      before,
      after,
      changed: before !== after,
      beforeHash: sha256(before),
    });
  }
  return changes;
}

/**
 * Writes what `previewChatHosts` shows, but only when every file still has the content the caller previewed:
 * `expected` holds the `beforeHash` of each previewed file. Everything is checked before the first write, so a
 * conflict (`VersionConflict`) or a malformed file (`InvalidParams`) leaves all files untouched. Returns the
 * repo-relative paths written.
 */
export function applyChatHosts(
  root: string,
  hosts: ChatHostId[],
  disconnect: boolean,
  expected: { path: string; beforeHash: string }[],
): string[] {
  const changes = previewChatHosts(root, hosts, disconnect);
  const expectedByPath = new Map(expected.map((e) => [e.path, e.beforeHash]));
  const stale: string[] = [];
  for (const change of changes) {
    const hash = expectedByPath.get(change.path);
    if (change.changed ? hash !== change.beforeHash : hash !== undefined && hash !== change.beforeHash) {
      stale.push(change.path);
    }
  }
  if (stale.length > 0) {
    throw new OrchestraError(
      ErrorCodes.VersionConflict,
      `changed since the preview: ${stale.join(', ')}. Preview again before applying.`,
      { paths: stale },
    );
  }
  const written: string[] = [];
  for (const change of changes) {
    if (!change.changed || change.after === null) continue;
    const file = path.join(root, ...change.path.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, change.after, 'utf8');
    written.push(change.path);
  }
  return written;
}
