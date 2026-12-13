import * as vscode from 'vscode';
import * as fs from 'fs';

/**
 * [local] Local Replica の同期の記録を、設定 overleaf-workshop.localReplica.syncLogFile のファイルに残す（空なら残さない）。
 * 新しいファイルが上がらない・保存が上がらないときに、どこで止まったかを見るため
 */
export function syncLog(msg: string) {
    const file = vscode.workspace.getConfiguration('overleaf-workshop').get<string>('localReplica.syncLogFile', '');
    if (!file) { return; }
    try { fs.appendFileSync(file, `${new Date().toLocaleString()} ${msg}\n`); } catch (error) { /* ignore */ }
}
