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
      // Supports query format: orchestra-git:/<path>?ref=<ref> OR legacy authority format: orchestra-git://<ref>/<path>
      let ref = '';
      let filePath = '';

      if (uri.query) {
        const queryParams = new URLSearchParams(uri.query);
        ref = queryParams.get('ref') ?? '';
        filePath = uri.path.replace(/^\//, '');
      } else {
        ref = decodeURIComponent(uri.authority);
        filePath = uri.path.replace(/^\//, '');
      }

      if (!ref || !filePath) return '';

      const res = await this.coreManager.call('file.readAtRef', { ref, path: filePath });
      return res.content;
    } catch {
      // If file does not exist at ref (e.g. newly added file or deleted file), return empty string
      return '';
    }
  }
}
