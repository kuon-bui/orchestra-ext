import { describe, expect, it } from 'vitest';
import { createMockVscode, MockUri } from './helpers/mock-vscode.ts';

describe('mock-vscode harness', () => {
  it('creates URIs and formats file paths', () => {
    const uri = MockUri.file('C:\\Users\\user\\code\\test.ts');
    expect(uri.scheme).toBe('file');
    expect(uri.fsPath).toContain('test.ts');

    const parsed = MockUri.parse('orchestra-git://main/src/index.ts');
    expect(parsed.scheme).toBe('orchestra-git');
    expect(parsed.authority).toBe('main');
    expect(parsed.path).toBe('/src/index.ts');
  });

  it('registers and executes commands', async () => {
    const vscode = createMockVscode();
    let called = false;
    const sub = vscode.commands.registerCommand('test.cmd', (arg) => {
      called = arg as boolean;
      return 'ok';
    });

    const res = await vscode.commands.executeCommand('test.cmd', true);
    expect(res).toBe('ok');
    expect(called).toBe(true);

    sub.dispose();
    const after = await vscode.commands.executeCommand('test.cmd');
    expect(after).toBeUndefined();
  });

  it('manages status bar item properties and visibility', () => {
    const vscode = createMockVscode();
    const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
    expect(item.isVisible()).toBe(false);

    item.text = '$(organization) Orchestra: 1 agent';
    item.show();
    expect(item.text).toContain('Orchestra');
    expect(item.isVisible()).toBe(true);

    item.hide();
    expect(item.isVisible()).toBe(false);
  });
});
