import { describe, expect, it } from 'vitest';
import { clickPermission, liveUpdateSeen } from '../../scripts/g3/driver-logic.mjs';
import {
  advancedSettingsXml,
  ideaConfigArgs,
  ideProductName,
  orchestraSettingsXml,
  sandboxPaths,
} from '../../scripts/g3/intellij-launch.mjs';

describe('G3 driver: IntelliJ sandbox', () => {
  it('turns off opening README.md on the first project open (an Advanced Setting, not a registry key)', () => {
    expect(advancedSettingsXml()).toBe(
      [
        '<application>',
        '  <component name="AdvancedSettings">',
        '    <option name="settings">',
        '      <map>',
        '        <entry key="ide.open.readme.md.on.startup" value="false" />',
        '      </map>',
        '    </option>',
        '  </component>',
        '</application>',
        '',
      ].join('\n'),
    );
  });

  it('writes the core path and env in the format of the plugin settings, escaped', () => {
    const xml = orchestraSettingsXml({
      corePath: 'C:\\core & "x"\\orchestra-core.exe',
      coreEnv: { ORCHESTRA_HOME: 'C:\\tmp\\<home>' },
    });
    expect(xml).toBe(
      [
        '<application>',
        '  <component name="OrchestraSettings">',
        '    <option name="corePath" value="C:\\core &amp; &quot;x&quot;\\orchestra-core.exe" />',
        '    <option name="coreEnv">',
        '      <map>',
        '        <entry key="ORCHESTRA_HOME" value="C:\\tmp\\&lt;home&gt;" />',
        '      </map>',
        '    </option>',
        '  </component>',
        '</application>',
        '',
      ].join('\n'),
    );
    expect(orchestraSettingsXml({ corePath: '/core' })).not.toContain('coreEnv');
  });

  it('reads the product name from the IDE startup line', () => {
    const line =
      '2026-11-19 10:39:32,906 [     21]   INFO - #c.i.p.i.b.AppStarter - IDE: IntelliJ IDEA (build #IU-261.27258.48, Wed, 12 Aug 2026 05:01:00 GMT)';
    expect(ideProductName(`noise\n${line}\nmore`)).toBe('IntelliJ IDEA');
    expect(ideProductName('nothing yet')).toBeNull();
  });

  it('puts config and idea.log in the runIdeForG3 folders of the sandbox', () => {
    const p = sandboxPaths('/tmp/sbx');
    expect(p.options.replace(/\\/g, '/')).toBe('/tmp/sbx/config_runIdeForG3/options');
    expect(p.ideaLog.replace(/\\/g, '/')).toBe('/tmp/sbx/log_runIdeForG3/idea.log');
  });

  it('finds the IDE JVM by its config path in the spelling Gradle uses (forward slashes on Windows)', () => {
    expect(ideaConfigArgs('/tmp/sbx')).toContain('-Didea.config.path=/tmp/sbx/config_runIdeForG3');
    for (const arg of ideaConfigArgs('/tmp/sbx')) expect(arg.replace(/\\/g, '/')).toBe('-Didea.config.path=/tmp/sbx/config_runIdeForG3');
  });
});

describe('G3 driver: VS Code live update', () => {
  it('needs the card to appear and change state with no reload of the board', () => {
    expect(liveUpdateSeen({ timeOriginAtStart: 1, timeOriginAtEnd: 1, states: ['planning', 'awaiting_plan_approval', 'running'] })).toBe(true);
  });

  it('is false when the card never appeared or never changed state', () => {
    expect(liveUpdateSeen({ timeOriginAtStart: 1, timeOriginAtEnd: 1, states: [] })).toBe(false);
    expect(liveUpdateSeen({ timeOriginAtStart: 1, timeOriginAtEnd: 1, states: ['running', 'running'] })).toBe(false);
  });

  it('is false when the board was reloaded (its time origin changed) or could not be read', () => {
    expect(liveUpdateSeen({ timeOriginAtStart: 1, timeOriginAtEnd: 2, states: ['planning', 'running'] })).toBe(false);
    expect(liveUpdateSeen({ timeOriginAtStart: 1, timeOriginAtEnd: undefined, states: ['planning', 'running'] })).toBe(false);
  });
});

describe('G3 driver: answering a permission question in IntelliJ', () => {
  it('reports answered when the click goes through', async () => {
    expect(await clickPermission({ click: async () => {}, stillShown: async () => true })).toBe('answered');
  });

  it('reports gone when the click fails because the question was answered elsewhere', async () => {
    const click = async () => {
      throw new Error('locator.click: Timeout 5000ms exceeded.');
    };
    expect(await clickPermission({ click, stillShown: async () => false })).toBe('gone');
  });

  it('rethrows a failed click while the question is still shown', async () => {
    const click = async () => {
      throw new Error('locator.click: Timeout 5000ms exceeded.');
    };
    await expect(clickPermission({ click, stillShown: async () => true })).rejects.toThrow(/Timeout/);
  });
});
