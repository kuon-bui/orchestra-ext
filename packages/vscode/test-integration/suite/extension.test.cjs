const assert = require('node:assert');
const vscode = require('vscode');

suite('Orchestra Extension Integration', function () {
  this.timeout(30_000);

  test('I1: Extension activates successfully', async () => {
    // Extension should auto-activate via activationEvents
    const ext = vscode.extensions.getExtension('orchestra.orchestra-vscode');
    assert.ok(ext, 'Extension should be found');

    if (!ext.isActive) {
      await ext.activate();
    }
    assert.ok(ext.isActive, 'Extension should be active');
  });

  test('I2: Command orchestra.openBoard runs without error', async () => {
    const result = await vscode.commands.executeCommand('orchestra.openBoard');
    // Command returns true on success
    assert.strictEqual(result, true);
  });

  test('I3: Diff provider orchestra-git: scheme registered', async () => {
    // Attempting to open a document with orchestra-git: scheme should not
    // throw "no provider" — it may fail with a git error if core is not
    // running, but the provider itself should be registered.
    try {
      const uri = vscode.Uri.parse('orchestra-git:/dummy.txt?ref=main');
      await vscode.workspace.openTextDocument(uri);
      // If core is running, this succeeds
    } catch (err) {
      // Expected: "Not connected to Orchestra core" or similar RPC error —
      // NOT "no provider registered for scheme"
      const msg = err.message || String(err);
      assert.ok(
        !msg.includes('no provider') && !msg.includes('no text document content provider'),
        `Provider should be registered, but got: ${msg}`,
      );
    }
  });

  test('I4: Commands are registered in command palette', async () => {
    const allCommands = await vscode.commands.getCommands(true);
    const orchestraCommands = allCommands.filter((c) => c.startsWith('orchestra.'));
    assert.ok(
      orchestraCommands.length >= 4,
      `Expected at least 4 orchestra commands, got ${orchestraCommands.length}: ${orchestraCommands.join(', ')}`,
    );
    assert.ok(orchestraCommands.includes('orchestra.openBoard'));
    assert.ok(orchestraCommands.includes('orchestra.newTask'));
    assert.ok(orchestraCommands.includes('orchestra.checkAgents'));
    assert.ok(orchestraCommands.includes('orchestra.connectChatHosts'));
  });
});
