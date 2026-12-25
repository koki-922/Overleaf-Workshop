import * as vscode from 'vscode';
import { ROOT_NAME, ELEGANT_NAME } from './consts';

import { RemoteFileSystemProvider, VirtualFileSystem } from './core/remoteFileSystemProvider';
import { ProjectManagerProvider } from './core/projectManagerProvider';
import { PdfViewEditorProvider } from './core/pdfViewEditorProvider';
import { CompileManager } from './compile/compileManager';
import { LangIntellisenseProvider } from './intellisense';
import { LocalReplicaSCMProvider } from './scm/localReplicaSCM';
import { resyncLocalReplica } from './scm/replicaResync';
import { syncLog, syncStopped, describeError } from './utils/syncLog';

export function activate(context: vscode.ExtensionContext) {
    // Register: [core] RemoteFileSystemProvider
    const remoteFileSystemProvider = new RemoteFileSystemProvider(context);
    context.subscriptions.push( ...remoteFileSystemProvider.triggers );

    // Register: [core] ProjectManagerProvider on Activitybar
    const projectManagerProvider = new ProjectManagerProvider(context);
    context.subscriptions.push( ...projectManagerProvider.triggers );

    // Register: [core] PdfViewEditorProvider
    const pdfViewEditorProvider = new PdfViewEditorProvider(context);
    context.subscriptions.push( ...pdfViewEditorProvider.triggers );

    // Register: [compile] CompileManager on Statusbar
    const compileManager = new CompileManager(remoteFileSystemProvider);
    context.subscriptions.push( ...compileManager.triggers );

    // Register: [intellisense] LangIntellisenseProvider
    const langIntellisenseProvider = new LangIntellisenseProvider(context, remoteFileSystemProvider);
    context.subscriptions.push( ...langIntellisenseProvider.triggers );

    // [local] 外からの指示: vscode://koki-922.overleaf-workshop-local/resync で同期をやり直す
    // （Claude がシェルから `code --profile <プロファイル> --open-url "<URI>"` で送る）
    context.subscriptions.push(vscode.window.registerUriHandler({
        handleUri(uri: vscode.Uri) {
            syncLog(`uri: ${uri.toString()} を受け取りました（ウィンドウ: ${vscode.workspace.name ?? '(フォルダなし)'}）`);
            if (uri.path.replace(/\/+$/, '')==='/resync') {
                resyncLocalReplica(context, 'uri');
            } else {
                syncLog(`uri: 知らない指示です（使えるのは /resync）`);
            }
        }
    }));

    // activate vfs for local replica
    LocalReplicaSCMProvider.readSettings()
    .then(async setting => {
        if (setting?.uri) {
            const uri = vscode.Uri.parse(setting.uri);
            if (uri.scheme===ROOT_NAME) {
                syncLog(`activate: replica のワークスペースを開きました（${setting.projectName ?? uri.path}）。Overleaf につなぎます`);
                // activate vfs
                let vfs: VirtualFileSystem;
                try {
                    vfs = (await (await vscode.commands.executeCommand('remoteFileSystem.prefetch', uri))) as VirtualFileSystem;
                } catch (error) {
                    // [local] ログインしていないと VirtualFileSystem を作れない（元は何も出さずに止まっていた）
                    syncStopped(`${uri.authority} にログインしていないので、Overleaf につなげません（${describeError(error)}）`, true);
                    return;
                }
                try {
                    await vfs.init();
                } catch (error) {
                    syncLog(`【同期が止まっています】 Overleaf につなげませんでした: ${describeError(error)}`);
                    return;
                }
                vscode.commands.executeCommand('setContext', `${ROOT_NAME}.activate`, true);
                // activate compile & preview
                if (setting?.enableCompileNPreview) {
                    vscode.commands.executeCommand('setContext', `${ROOT_NAME}.activateCompile`, true);
                }
            }
        }
    });
}

export function deactivate() {
    vscode.commands.executeCommand('setContext', `${ROOT_NAME}.activate`, false);
    vscode.commands.executeCommand('setContext', `${ROOT_NAME}.activateCompile`, false);
}