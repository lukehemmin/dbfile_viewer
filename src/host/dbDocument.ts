/**
 * CustomDocument wrapper tying 1 open .db tab (or split group) to 1 DatabaseSession.
 */

import * as vscode from 'vscode';
import type { SessionResult } from '../core/hostPorts';
import type { DatabaseSession } from '../core/session';

export class DbDocument implements vscode.CustomDocument {
  constructor(
    public readonly uri: vscode.Uri,
    public readonly opened: SessionResult<DatabaseSession>,
    public readonly label: string,
  ) {}

  dispose(): void {
    if (this.opened.ok) {
      void this.opened.data.close();
    }
  }
}
