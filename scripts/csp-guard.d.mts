export const CSP_FORBIDDEN: RegExp[];
export function cspViolations(text: string): string[];
export function cspViolationsInDir(dir: string): Array<{ file: string; found: string[] }>;
