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

/**
 * [local] エラーの中身を文字列にする。Overleaf の socket のエラーはただのオブジェクトで、
 * そのまま文字列にすると [object Object] になり原因が分からない
 */
export function describeError(error: any): string {
    if (error===undefined || error===null) { return String(error); }
    if (error instanceof Error) {
        const inner = (error as any).message;
        return `${error.name}: ${typeof inner==='string' ? inner : safeJson(inner)}`;
    }
    if (typeof error==='object') { return safeJson(error); }
    return String(error);
}

function safeJson(value: any): string {
    try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
}
