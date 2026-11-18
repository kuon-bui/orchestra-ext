import { EMBEDDED_ADAPTERS } from '../agents/embedded-adapters.ts';
import type { CliIo } from './io.ts';

export { EMBEDDED_ADAPTERS };

const USAGE = `Usage: orchestra adapter <name>

Runs an embedded ACP adapter over stdio (the core launches it). Names: ${Object.keys(EMBEDDED_ADAPTERS).join(', ')}
`;

/** Hidden command (not in the help). Returns once the adapter serves; stdin keeps the process alive. */
export async function runAdapter(
  argv: string[],
  io: CliIo,
  adapters: Record<string, () => Promise<unknown>> = EMBEDDED_ADAPTERS,
): Promise<number> {
  const [name] = argv;
  if (name === undefined) {
    io.stderr.write(USAGE);
    return 2;
  }
  if (name === '--help' || name === '-h') {
    io.stdout.write(USAGE);
    return 0;
  }
  const load = Object.hasOwn(adapters, name) ? adapters[name] : undefined;
  if (load === undefined) {
    io.stderr.write(`orchestra adapter: unknown adapter "${name}"\n\n${USAGE}`);
    return 2;
  }
  await load();
  return 0;
}
