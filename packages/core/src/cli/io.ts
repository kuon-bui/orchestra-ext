import type { Readable, Writable } from 'node:stream';

export type CliIo = {
  stdin: Readable & { isTTY?: boolean };
  stdout: Writable;
  stderr: Writable;
};

export const processIo: CliIo = { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr };
