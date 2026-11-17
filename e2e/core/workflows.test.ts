import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}
interface Job {
  needs?: string | string[];
  if?: string;
  env?: Record<string, string>;
  permissions?: Record<string, string>;
  'runs-on'?: string;
  outputs?: Record<string, string>;
  strategy?: { matrix?: { include?: { target: string; os: string }[] } };
  steps?: Step[];
}
interface Workflow {
  jobs: Record<string, Job>;
}

function load(rel: string): { text: string; wf: Workflow } {
  const text = readFileSync(path.join(rootDir, rel), 'utf8');
  return { text, wf: parse(text) as Workflow };
}

const TARGETS: Record<string, string> = {
  'win32-x64': 'windows-latest',
  'linux-x64': 'ubuntu-latest',
  'linux-arm64': 'ubuntu-24.04-arm',
  'darwin-x64': 'macos-15-intel',
  'darwin-arm64': 'macos-latest',
};

const release = load('.github/workflows/release-please.yml');
const ci = load('.github/workflows/ci.yml');

function jobOf(wf: Workflow, name: string): Job {
  const job = wf.jobs[name];
  if (!job) throw new Error(`missing job ${name}`);
  return job;
}

function allSteps(wf: Workflow): Step[] {
  return Object.values(wf.jobs).flatMap((j) => j.steps ?? []);
}

describe('GitHub workflows', () => {
  it('every uses: is pinned to a version tag or a SHA, never a branch', () => {
    for (const wf of [release.wf, ci.wf]) {
      const uses = allSteps(wf)
        .map((s) => s.uses)
        .filter((u): u is string => typeof u === 'string');
      expect(uses.length).toBeGreaterThan(0);
      for (const u of uses) {
        expect(u).toMatch(/@(v\d+(\.\d+){0,2}|[0-9a-f]{40})$/);
      }
    }
  });

  it('release-please job uses the pinned action with the config and manifest and exposes outputs', () => {
    const job = jobOf(release.wf, 'release-please');
    const step = job.steps?.find((s) => s.uses?.startsWith('googleapis/release-please-action@'));
    expect(step).toBeDefined();
    expect(step?.with?.['config-file']).toBe('release-please-config.json');
    expect(step?.with?.['manifest-file']).toBe('.release-please-manifest.json');
    expect(job.outputs?.release_created).toBeDefined();
    expect(job.outputs?.tag_name).toBeDefined();
    expect(job.permissions).toMatchObject({ contents: 'write', 'pull-requests': 'write' });
  });

  it('build matrix has the five targets exactly once with their runners', () => {
    const job = jobOf(release.wf, 'build');
    const include = job.strategy?.matrix?.include ?? [];
    expect(include).toHaveLength(5);
    const map = Object.fromEntries(include.map((e) => [e.target, e.os]));
    expect(map).toEqual(TARGETS);
    expect(job['runs-on']).toContain('matrix.os');
    const pack = job.steps?.find((s) => s.run?.includes('package:vsix'));
    expect(pack?.run).toContain('--target ${{ matrix.target }}');
    for (const t of Object.keys(TARGETS)) {
      const occurrences = release.text.split(new RegExp(`target:\\s*${t}\\b`)).length - 1;
      expect(occurrences).toBe(1);
    }
  });

  it('build, upload and publish only run when release_created is true', () => {
    const cond = /needs\.release-please\.outputs\.release_created\s*==\s*'true'/;
    for (const name of ['build', 'upload', 'publish']) {
      const job = jobOf(release.wf, name);
      expect(job.if, name).toMatch(cond);
    }
    expect(jobOf(release.wf, 'build').needs).toContain('release-please');
    expect(jobOf(release.wf, 'upload').needs).toContain('build');
    expect(jobOf(release.wf, 'publish').needs).toContain('build');
  });

  it('upload job uploads VSIX, SEA binaries and SHA256SUMS to the release with contents: write', () => {
    const job = jobOf(release.wf, 'upload');
    expect(job.permissions?.contents).toBe('write');
    const text = (job.steps ?? []).map((s) => s.run ?? '').join('\n');
    expect(text).toContain('SHA256SUMS');
    expect(text).toContain('gh release upload');
    const env = (job.steps ?? []).map((s) => JSON.stringify(s.env ?? {})).join('\n');
    expect(env).toContain('needs.release-please.outputs.tag_name');
    const build = (jobOf(release.wf, 'build').steps ?? []).map((s) => s.run ?? '').join('\n');
    expect(build).toContain('dist/vsix');
    expect(build).toContain('dist/sea');
  });

  it('publish steps read each secret into a job env var and are guarded by an if on it', () => {
    const job = jobOf(release.wf, 'publish');
    expect(job.env?.VSCE_PAT).toBe('${{ secrets.VSCE_PAT }}');
    expect(job.env?.OVSX_PAT).toBe('${{ secrets.OVSX_PAT }}');
    const steps = job.steps ?? [];
    for (const [tool, secret] of [
      ['vsce', 'VSCE_PAT'],
      ['ovsx', 'OVSX_PAT'],
    ] as const) {
      const publish = steps.find((s) => s.run?.includes(`${tool}@`) && s.run.includes('publish'));
      expect(publish, tool).toBeDefined();
      expect(publish?.run).toMatch(new RegExp(`${tool}@\\d+\\.\\d+\\.\\d+ publish`));
      expect(publish?.run).toContain('--packagePath');
      expect(publish?.if).toMatch(new RegExp(`env\\.${secret}\\s*!=\\s*''`));
      const warn = steps.find((s) => s.run?.includes('::warning::') && s.if?.includes(`env.${secret}`));
      expect(warn, `${tool} warning`).toBeDefined();
    }
    // Secrets are never referenced in step-level conditions.
    for (const s of steps) expect(s.if ?? '').not.toContain('secrets.');
  });

  it('jobs declare minimal permissions', () => {
    for (const [name, job] of Object.entries(release.wf.jobs)) {
      expect(job.permissions, name).toBeDefined();
    }
    expect(jobOf(release.wf, 'build').permissions?.contents).toBe('read');
    expect(jobOf(release.wf, 'publish').permissions?.contents).toBe('read');
  });

  it('ci builds the Windows VSIX in package-win and uploads it as an artifact', () => {
    const job = jobOf(ci.wf, 'package-win');
    expect(job['runs-on']).toBe('windows-latest');
    expect(job.steps?.some((s) => s.run?.includes('pnpm run package:vsix'))).toBe(true);
    const upload = job.steps?.find((s) => s.uses?.startsWith('actions/upload-artifact@'));
    expect(upload?.with?.path).toContain('dist/vsix');
  });
});
