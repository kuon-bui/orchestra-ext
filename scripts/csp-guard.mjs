// The IDE webviews run the board under a CSP without 'unsafe-eval' (board-provider.ts). Code that compiles code at
// runtime (Ajv validators, some template engines) throws there before React renders, and the board stays blank.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** Runtime code compilation the webview CSP rejects. Word boundaries keep `retrieval(` from matching. */
export const CSP_FORBIDDEN = [/\bnew Function\s*\(/, /\beval\s*\(/];

/** The forbidden constructs found in one script's text. */
export function cspViolations(text) {
  return CSP_FORBIDDEN.flatMap((re) => {
    const m = re.exec(text);
    return m ? [m[0]] : [];
  });
}

/** `{ file, found }` for each `.js` file under `dir` (recursively) that would break under the webview CSP. */
export function cspViolationsInDir(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...cspViolationsInDir(full));
    else if (entry.name.endsWith('.js')) {
      const found = cspViolations(readFileSync(full, 'utf8'));
      if (found.length > 0) out.push({ file: full, found });
    }
  }
  return out;
}
