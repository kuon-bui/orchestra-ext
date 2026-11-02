import type * as vscode from 'vscode';
import type { CoreManager } from './core-manager.ts';

export class OrchestraGitContentProvider {
  static readonly scheme = 'orchestra-git';

  private readonly coreManager: CoreManager;

  constructor(coreManager: CoreManager) {
    this.coreManager = coreManager;
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    try {
      // uri format: orchestra-git://<ref>/<path>
      const ref = uri.authority;
      const path = uri.path.replace(/^\//, '');
      const res = await this.coreManager.call('file.readAtRef', { ref, path });
      return res.content;
    } catch {
      // If file does not exist at ref (e.g. newly added file or deleted file), return empty string
      return '';
    }
  }
}
