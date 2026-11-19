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
  'continue-on-error'?: boolean;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}
interface Job {
  needs?: string | string[];
  concurrency?: { group?: string; 'cancel-in-progress'?: boolean };
  if?: string;
  env?: Record<string, string>;
  permissions?: Record<string, string>;
  'runs-on'?: string;
  outputs?: Record<string, string>;
  strategy?: { matrix?: { include?: { target: string; os: string }[] } };
  steps?: Step[];
}
interface Workflow {
  on?: Record<
    string,
    { inputs?: Record<string, { required?: boolean; type?: string; default?: unknown }> } | null
  >;
  permissions?: Record<string, string>;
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
const publish = load('.github/workflows/publish.yml');

function jobOf(wf: Workflow, name: string): Job {
  const job = wf.jobs[name];
  if (!job) throw new Error(`missing job ${name}`);
  return job;
}

function allSteps(wf: Workflow): Step[] {
  return Object.values(wf.jobs).flatMap((j) => j.steps ?? []);
}

describe('GitHub workflows', () => {
  it('every uses: is pinned by a full 40-hex commit SHA with its version tag in a trailing comment (P2.18 B7)', () => {
    for (const { text, wf } of [release, ci, publish]) {
      const uses = allSteps(wf)
        .map((s) => s.uses)
        .filter((u): u is string => typeof u === 'string');
      expect(uses.length).toBeGreaterThan(0);
      for (const u of uses) {
        expect(u).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
        // The same line in the file names the tag, e.g. `# v4.4.0`.
        const line = text.split(/\r?\n/).find((l) => l.includes(u));
        expect(line, u).toMatch(/@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
      }
    }
  });

  it('jobs that build the SEA use the exact Node that has --build-sea; the checks stay on Node 24 (P2.18 F1)', () => {
    const nodeOf = (job: Job) =>
      job.steps?.find((s) => s.uses?.startsWith('actions/setup-node@'))?.with?.['node-version'];
    expect(String(nodeOf(jobOf(ci.wf, 'package-win')))).toBe('25.9.0');
    expect(String(nodeOf(jobOf(release.wf, 'build')))).toBe('25.9.0');
    expect(String(nodeOf(jobOf(ci.wf, 'check')))).toBe('24');
  });

  it('ci runs only for pull requests, not for pushes to main', () => {
    expect(Object.keys(ci.wf.on ?? {})).toEqual(['pull_request']);
  });

  it('release-please runs on every push to main, direct commits included', () => {
    expect(release.wf.on).toEqual({ push: { branches: ['main'] } });
    expect(release.wf.jobs['from-pr']).toBeUndefined();
    const job = jobOf(release.wf, 'release-please');
    expect(job.needs).toBeUndefined();
    expect(job.if).toBeUndefined();
  });

  it('release-please job uses the pinned action with the config and manifest and exposes outputs', () => {
    const job = jobOf(release.wf, 'release-please');
    const step = job.steps?.find((s) => s.uses?.startsWith('googleapis/release-please-action@'));
    expect(step).toBeDefined();
    expect(step?.with?.['config-file']).toBe('release-please-config.json');
    expect(step?.with?.['manifest-file']).toBe('.release-please-manifest.json');
    expect(job.outputs?.release_created).toBeDefined();
    expect(job.outputs?.tag_name).toBeDefined();
    expect(job.permissions).toMatchObject({ contents: 'write', 'pull-requests': 'write', issues: 'write' });
    expect(job.concurrency).toEqual({ group: 'release-please', 'cancel-in-progress': false });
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
    // publish.yml downloads the VSIX files from the release, so it is started only after they are uploaded.
    expect(jobOf(release.wf, 'publish').needs).toContain('upload');
  });

  it('release-please dispatches publish.yml with the release tag instead of publishing itself', () => {
    const job = jobOf(release.wf, 'publish');
    expect(job.permissions).toEqual({ actions: 'write' });
    const steps = job.steps ?? [];
    expect(steps).toHaveLength(1);
    expect(steps[0]?.run).toContain('gh workflow run publish.yml');
    expect(steps[0]?.run).toContain('-f tag="$TAG"');
    expect(steps[0]?.env?.TAG).toBe('${{ needs.release-please.outputs.tag_name }}');
    expect(release.text).not.toContain('vsce publish');
    expect(release.text).not.toContain('ovsx publish');
    expect(release.text).not.toContain('secrets.');
  });

  it('publish.yml runs only by workflow_dispatch with a required tag and per-registry switches', () => {
    expect(Object.keys(publish.wf.on ?? {})).toEqual(['workflow_dispatch']);
    const inputs = publish.wf.on?.workflow_dispatch?.inputs ?? {};
    expect(inputs.tag).toMatchObject({ required: true, type: 'string' });
    expect(inputs.marketplace).toMatchObject({ type: 'boolean', default: true });
    expect(inputs.openvsx).toMatchObject({ type: 'boolean', default: true });
    expect(publish.wf.permissions).toEqual({ contents: 'read' });
    expect(jobOf(publish.wf, 'publish').concurrency).toEqual({
      group: 'publish-${{ inputs.tag }}',
      'cancel-in-progress': false,
    });
  });

  it('publish.yml downloads the release VSIX files and checks them against SHA256SUMS', () => {
    const steps = jobOf(publish.wf, 'publish').steps ?? [];
    const dl = steps.find((s) => s.run?.includes('gh release download'));
    expect(dl?.env).toEqual({ GH_TOKEN: '${{ github.token }}', TAG: '${{ inputs.tag }}' });
    expect(dl?.run).toContain("--pattern '*.vsix' --pattern SHA256SUMS");
    expect(dl?.run).toContain('sha256sum --check --strict');
    const publishSteps = steps.filter((s) => /(vsce|ovsx) publish/.test(s.run ?? ''));
    expect(publishSteps.length).toBe(2);
    for (const s of publishSteps) expect(steps.indexOf(s)).toBeGreaterThan(steps.indexOf(dl as Step));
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

  it('publish runs the locked vsce (OIDC) and ovsx (PAT) from the tag, secrets only in the Open VSX step (P2.20)', () => {
    const job = jobOf(publish.wf, 'publish');
    // No job-level env: every other step (checkout, install, download) runs without a secret.
    expect(job.env).toBeUndefined();
    const steps = job.steps ?? [];
    const checkout = steps.find((s) => s.uses?.startsWith('actions/checkout@'));
    expect(checkout?.with?.ref).toBe('${{ inputs.tag }}');
    expect(steps.some((s) => s.run === 'pnpm install --frozen-lockfile')).toBe(true);

    // Marketplace: trusted publishing (OIDC), opt-in through the VSCE_OIDC repository variable.
    const vsce = steps.find((s) => s.run?.includes('exec vsce publish'));
    expect(vsce).toBeDefined();
    expect(vsce?.run).toContain('pnpm --filter orchestra-vscode exec vsce publish');
    expect(vsce?.run).toContain('--oidc');
    expect(vsce?.run).toContain('--packagePath');
    expect(vsce?.run).toContain('--skip-duplicate');
    expect(vsce?.run).not.toContain('npx');
    expect(vsce?.run).not.toContain('--pat');
    expect(vsce?.if).toBe("${{ inputs.marketplace && vars.VSCE_OIDC == 'true' }}");
    expect(vsce?.env).toBeUndefined();
    // Without the variable a separate step warns instead of failing the exchange.
    const skipped = steps.find((s) => s.run?.includes('Marketplace publish skipped'));
    expect(skipped).toBeDefined();
    expect(skipped?.if).toBe("${{ inputs.marketplace && vars.VSCE_OIDC != 'true' }}");
    expect(skipped?.run).toContain(
      '::warning::Marketplace publish skipped: set the repository variable VSCE_OIDC=true after configuring trusted publishing for the publisher',
    );

    // Open VSX has no OIDC: it keeps its PAT, visible only to its own step.
    const ovsx = steps.find((s) => s.run?.includes('exec ovsx publish'));
    expect(ovsx).toBeDefined();
    expect(ovsx?.run).toContain('pnpm exec ovsx publish');
    expect(ovsx?.run).not.toContain('npx');
    expect(ovsx?.run).toContain('--packagePath');
    expect(ovsx?.run).toContain('--skip-duplicate');
    expect(ovsx?.if).toBe('${{ inputs.openvsx }}');
    expect(ovsx?.env).toEqual({ OVSX_PAT: '${{ secrets.OVSX_PAT }}' });
    expect(ovsx?.run).toContain('if [ -z "$OVSX_PAT" ]');
    expect(ovsx?.run).toContain('::warning::');

    // Only the Open VSX step sees a secret, and no condition reads one.
    const withSecrets = steps.filter((s) => JSON.stringify(s.env ?? {}).includes('secrets.'));
    expect(withSecrets).toEqual([ovsx]);
    for (const s of steps) expect(s.if ?? '').not.toContain('secrets.');
  });

  it('no workflow mentions VSCE_PAT any more (P2.20)', () => {
    for (const { text } of [release, ci, publish]) expect(text).not.toContain('VSCE_PAT');
  });

  it('ovsx is an exact-pinned root devDependency and vsce an exact one of the extension', () => {
    const rootPkg = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
    const extPkg = JSON.parse(readFileSync(path.join(rootDir, 'packages/vscode/package.json'), 'utf8'));
    expect(rootPkg.devDependencies.ovsx).toMatch(/^\d+\.\d+\.\d+$/);
    expect(extPkg.devDependencies['@vscode/vsce']).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('build and publish check out without persisting the token in .git/config (P2.19 M4)', () => {
    for (const [wf, name] of [
      [release.wf, 'build'],
      [publish.wf, 'publish'],
    ] as const) {
      const checkouts = (jobOf(wf, name).steps ?? []).filter((s) => s.uses?.startsWith('actions/checkout@'));
      expect(checkouts.length, name).toBeGreaterThan(0);
      for (const c of checkouts) {
        expect(c.with?.['persist-credentials'], name).toBe(false);
        expect(c.uses).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);
      }
    }
  });

  it('jobs declare minimal permissions', () => {
    for (const wf of [release.wf, publish.wf]) {
      for (const [name, job] of Object.entries(wf.jobs)) {
        expect(job.permissions, name).toBeDefined();
      }
    }
    expect(jobOf(release.wf, 'build').permissions?.contents).toBe('read');
    expect(jobOf(publish.wf, 'publish').permissions?.contents).toBe('read');
  });

  it('only the publish job of publish.yml may request an OIDC token (id-token: write) (P2.20)', () => {
    expect(jobOf(publish.wf, 'publish').permissions).toEqual({ contents: 'read', 'id-token': 'write' });
    for (const wf of [release.wf, ci.wf, publish.wf]) {
      for (const [name, job] of Object.entries(wf.jobs)) {
        if (wf === publish.wf && name === 'publish') continue;
        expect(job.permissions?.['id-token'], name).toBeUndefined();
      }
    }
  });

  it('ci builds the Windows VSIX in package-win and uploads it as an artifact', () => {
    const job = jobOf(ci.wf, 'package-win');
    expect(job['runs-on']).toBe('windows-latest');
    expect(job.steps?.some((s) => s.run?.includes('pnpm run package:vsix'))).toBe(true);
    const upload = job.steps?.find((s) => s.uses?.startsWith('actions/upload-artifact@'));
    expect(upload?.with?.path).toContain('dist/vsix');
  });

  it('ci has an intellij job running gradle test, buildPlugin and verifyPlugin (P3.10)', () => {
    const job = jobOf(ci.wf, 'intellij');
    expect(job['runs-on']).toBe('ubuntu-latest');
    const steps = job.steps ?? [];
    expect(steps.some((s) => s.run?.includes('pnpm run build:web'))).toBe(true);
    const java = steps.find((s) => s.uses?.startsWith('actions/setup-java@'));
    expect(String(java?.with?.['java-version'])).toBe('21');
    const gradle = steps.find((s) => s.run?.includes('./gradlew'));
    expect(gradle?.run).toMatch(/\.\/gradlew .*test.*buildPlugin.*verifyPlugin/);
    expect(JSON.stringify(gradle)).toContain('intellij');
    // PRs verify against the build IDE only (already downloaded): recommended() fetched 4 IDEs and filled the disk.
    expect(gradle?.run).not.toContain('verifyRecommended');
  });

  it('verifyPlugin adds the newest IDEs only with -PverifyRecommended=true (P3.13)', () => {
    const gradle = readFileSync(path.join(rootDir, 'intellij/build.gradle.kts'), 'utf8');
    expect(gradle).toMatch(/gradleProperty\("verifyRecommended"\)[\s\S]*recommended\(\)/);
    expect(gradle).not.toMatch(/^\s*recommended\(\)\s*$/m);
  });

  it('release builds the plugin zip with the checksum table after build (P3.10)', () => {
    const job = jobOf(release.wf, 'intellij');
    expect(job.needs).toEqual(['release-please', 'build']);
    expect(job.if).toMatch(/needs\.release-please\.outputs\.release_created\s*==\s*'true'/);
    const steps = job.steps ?? [];
    const download = steps.find((s) => s.uses?.startsWith('actions/download-artifact@'));
    expect(download?.with?.pattern).toBe('release-*');
    const text = steps.map((s) => s.run ?? '').join('\n');
    expect(text).toContain('scripts/core-checksums.mjs');
    expect(text).toMatch(/buildPlugin .*-PcoreChecksums=/);
    const upload = steps.find((s) => s.uses?.startsWith('actions/upload-artifact@'));
    expect(upload?.with?.name).toBe('release-intellij');
    // The upload job attaches the zip and lists it in SHA256SUMS.
    expect(jobOf(release.wf, 'upload').needs).toContain('intellij');
    const uploadRun = (jobOf(release.wf, 'upload').steps ?? []).map((s) => s.run ?? '').join('\n');
    expect(uploadRun).toMatch(/sha256sum .*orchestra-intellij-\*\.zip/);
  });

  it('intellij jobs pin actions by sha and request no id-token (P3.10)', () => {
    for (const job of [jobOf(ci.wf, 'intellij'), jobOf(release.wf, 'intellij')]) {
      for (const s of job.steps ?? []) {
        if (s.uses) expect(s.uses).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
      }
      expect(job.permissions?.['id-token']).toBeUndefined();
      expect(JSON.stringify(job)).not.toMatch(/secrets\./);
    }
    expect(jobOf(release.wf, 'intellij').permissions).toEqual({ contents: 'read' });
    const checkouts = (jobOf(release.wf, 'intellij').steps ?? []).filter((s) => s.uses?.startsWith('actions/checkout@'));
    for (const c of checkouts) expect(c.with?.['persist-credentials']).toBe(false);
  });

  it('windows tests run in 3 shards; typecheck and lint once per OS (P3.13)', () => {
    // A 4-vCPU Windows runner took 13-20 min for `pnpm test` (git and process spawns are slow there).
    const job = jobOf(ci.wf, 'check');
    const include = (job.strategy?.matrix?.include ?? []) as unknown as { os: string; shard: string }[];
    expect(include).toEqual([
      { os: 'ubuntu-latest', shard: '1/1' },
      { os: 'macos-latest', shard: '1/1' },
      { os: 'windows-latest', shard: '1/3' },
      { os: 'windows-latest', shard: '2/3' },
      { os: 'windows-latest', shard: '3/3' },
    ]);
    const steps = job.steps ?? [];
    expect(steps.find((s) => s.run?.includes('vitest run'))?.run).toContain('--shard=${{ matrix.shard }}');
    for (const run of ['pnpm typecheck', 'pnpm lint']) {
      expect(steps.find((s) => s.run === run)?.if).toMatch(/startsWith\(matrix\.shard, '1\/'\)/);
    }
    expect(JSON.stringify(job)).not.toContain('Set-MpPreference');
  });

  it('ci verifies the plugin against IntelliJ 2026.2 too, and fails on its problems (P3.13)', () => {
    const steps = jobOf(ci.wf, 'intellij').steps ?? [];
    const newer = steps.find((s) => /verifyPlugin .*-PverifyIdes=262\./.test(s.run ?? ''));
    expect(newer).toBeDefined();
    expect(newer?.['continue-on-error']).toBeUndefined();
    const report = steps.find((s) => s.uses?.startsWith('actions/upload-artifact@'));
    expect(report?.if).toBe('always()');
    expect(String(report?.with?.path)).toContain('intellij/build/reports/pluginVerifier');
    const gradle = readFileSync(path.join(rootDir, 'intellij/build.gradle.kts'), 'utf8');
    expect(gradle).toContain('gradleProperty("verifyIdes")');
  });

  it('intellij jobs free runner disk before the IDE downloads (P3.13)', () => {
    // The first CI run failed with "No space left on device" while verifyPlugin downloaded the IDE.
    for (const job of [jobOf(ci.wf, 'intellij'), jobOf(release.wf, 'intellij')]) {
      const steps = job.steps ?? [];
      const free = steps.findIndex((s) => /rm -rf .*\/usr\/local\/lib\/android/.test(s.run ?? ''));
      const java = steps.findIndex((s) => s.uses?.startsWith('actions/setup-java@'));
      expect(free).toBeGreaterThanOrEqual(0);
      expect(free).toBeLessThan(java);
    }
  });
});
