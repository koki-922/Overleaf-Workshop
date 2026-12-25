import * as vscode from 'vscode';
import { GlobalStateManager } from '../utils/globalStateManager';
import { LocalReplicaSCMProvider } from './localReplicaSCM';
import { parseUri } from '../core/remoteFileSystemProvider';
import { syncLog, syncStopped, describeError } from '../utils/syncLog';

/*
 * [local] Local Replica の同期を、手を使わずに（Claude がシェルから）戻すための部品。
 *  - 登録の自動復元: 設定 overleaf-workshop.localReplica.autoRegisterPath にパスがあり、
 *    このウィンドウが「<そのパス>/<プロジェクト名>」の replica だけを開いていて、登録がないとき、
 *    「Create Source Control: Local Replica」と同じ登録をする（ログアウト → ログインで登録が消えるため）
 *  - 再同期の指示: vscode://koki-922.overleaf-workshop-local/resync を受けたら、
 *    ログインと Cookie を確かめ、必要なら登録を戻し、ウィンドウを読み込み直してつなぎ直す
 * ログイン（パスワード・Cookie の入力）は利用者がする。ここではしない
 */

function autoRegisterPath(): string {
    return vscode.workspace.getConfiguration('overleaf-workshop').get<string>('localReplica.autoRegisterPath', '').trim();
}

function samePath(a: string, b: string): boolean {
    const norm = (p: string) => {
        const s = p.replace(/[\\/]+$/, '');
        return process.platform==='win32' ? s.replace(/\//g, '\\').toLowerCase() : s;
    };
    return norm(a)===norm(b);
}

/**
 * 設定のパスとプロジェクト名から、replica のフォルダを決める（フォルダは作らない）。
 * 手で登録するとき（validateBaseUri）と同じく、パスの最後がプロジェクト名でなければその下のフォルダを使う
 */
function expectedReplicaUri(projectName: string): vscode.Uri | undefined {
    const p = autoRegisterPath();
    if (!p) { return undefined; }
    let base = vscode.Uri.file(p);
    const folderName = LocalReplicaSCMProvider.sanitizeProjectFolderName(projectName);
    if (!base.path.endsWith(`/${folderName}`)) {
        base = vscode.Uri.joinPath(base, folderName);
    }
    return base;
}

function localReplicaPersists(context: vscode.ExtensionContext, serverName: string, projectId: string) {
    const persists = GlobalStateManager.getServerProjectSCMPersists(context, serverName, projectId);
    return Object.values(persists).filter(persist => persist.label===LocalReplicaSCMProvider.label);
}

/**
 * Local Replica の登録がなければ、条件を確かめて自動で登録する。
 * 戻り値: 'exists'（もとからある）/ 'registered'（いま登録した）/ 'skipped'（登録しなかった）
 */
export async function ensureLocalReplicaRegistered(context: vscode.ExtensionContext, serverName: string, projectId: string, projectName: string): Promise<'exists'|'registered'|'skipped'> {
    const existing = localReplicaPersists(context, serverName, projectId);
    const expected = expectedReplicaUri(projectName);
    if (existing.length!==0) {
        if (expected && !existing.some(persist => samePath(vscode.Uri.parse(persist.baseUri).fsPath, expected.fsPath))) {
            syncLog(`auto-register: 登録はあるが、場所が設定と違います（登録: ${existing.map(p => vscode.Uri.parse(p.baseUri).fsPath).join(', ')} / 設定: ${expected.fsPath}）。登録はそのままにします`);
        }
        return 'exists';
    }
    if (!expected) { return 'skipped'; } // 設定が空（自動で登録しない）

    // このウィンドウが、その replica のフォルダだけを開いているときだけ登録する（別の場所や二重のフォルダを作らないため）
    const folders = vscode.workspace.workspaceFolders;
    if (folders?.length!==1 || folders[0].uri.scheme!=='file' || !samePath(folders[0].uri.fsPath, expected.fsPath)) {
        syncLog(`auto-register: 登録しません（このウィンドウのワークスペースが replica ${expected.fsPath} の 1 つだけではない）`);
        return 'skipped';
    }
    const settings = await LocalReplicaSCMProvider.readSettings();
    if (!settings?.uri || parseUri(vscode.Uri.parse(settings.uri)).projectId!==projectId) {
        syncLog(`auto-register: 登録しません（${expected.fsPath}\\.overleaf\\settings.json がない、または別のプロジェクトを指している）`);
        return 'skipped';
    }

    // 登録はログイン情報の projects[] の中に置かれるので、プロジェクト一覧がまだなければ先に取る
    if (!GlobalStateManager.hasServerProject(context, serverName, projectId)) {
        const server = GlobalStateManager.getServers(context).find(item => item.server.name===serverName);
        if (server) {
            await GlobalStateManager.fetchServerProjects(context, server.api, serverName);
        }
        if (!GlobalStateManager.hasServerProject(context, serverName, projectId)) {
            syncLog(`auto-register: 登録できません（Overleaf のプロジェクト一覧に ${projectName} がない、または一覧を取れなかった）`);
            return 'skipped';
        }
    }

    // 手で登録したとき（SCMCollectionProvider.createSCM）と同じ形で残す
    GlobalStateManager.updateServerProjectSCMPersist(context, serverName, projectId, expected.toString(), {
        enabled: true,
        label: LocalReplicaSCMProvider.label,
        baseUri: expected.path,
        settings: {} as JSON,
    });
    syncLog(`auto-register: Local Replica を自動で登録しました: ${expected.fsPath}（手で登録したときと同じく、これから replica を Overleaf の内容で上書きします）`);
    return 'registered';
}

/**
 * ログインと Cookie を確かめる（プロジェクト一覧を取ってみる）
 */
export async function checkLogin(context: vscode.ExtensionContext, serverName: string, projectId?: string): Promise<'ok'|'not-logged-in'|'cookie-expired'|'no-project'> {
    const server = GlobalStateManager.getServers(context).find(item => item.server.name===serverName);
    if (server===undefined || server.server.login===undefined) { return 'not-logged-in'; }
    try {
        const projects = await GlobalStateManager.fetchServerProjects(context, server.api, serverName);
        if (projectId!==undefined && !projects.some(project => project.id===projectId)) { return 'no-project'; }
        return 'ok';
    } catch (error) {
        return 'cookie-expired';
    }
}

let resyncing = false;

/**
 * 同期をやり直す。ログインと Cookie を確かめ、必要なら登録を戻し、ウィンドウを読み込み直す
 * （読み込み直すと、つなぎ直して replica を Overleaf の内容に合わせ直す。違っていた手元のファイルは控えに残す）
 */
export async function resyncLocalReplica(context: vscode.ExtensionContext, reason: string): Promise<boolean> {
    if (resyncing) { syncLog(`resync (${reason}): すでにやり直し中なので飛ばします`); return false; }
    resyncing = true;
    try {
        syncLog(`resync (${reason}): 同期のやり直しを始めます`);
        const settings = await LocalReplicaSCMProvider.readSettings();
        if (!settings?.uri) {
            const msg = 'resync できません: このウィンドウは replica のワークスペースではありません（ワークスペースのフォルダが replica の 1 つだけで、.overleaf/settings.json があること）。先に replica のワークスペースを開いてから、もう一度送ってください';
            syncLog(msg);
            vscode.window.showWarningMessage(`Overleaf: ${msg}`);
            return false;
        }
        const {serverName, projectId, projectName} = parseUri(vscode.Uri.parse(settings.uri));

        const login = await checkLogin(context, serverName, projectId);
        switch (login) {
            case 'not-logged-in':
                syncStopped(`${serverName} にログインしていません`, true);
                return false;
            case 'cookie-expired':
                syncStopped(`${serverName} の Cookie の期限が切れています（ログアウトしてからログインし直す）`, true);
                return false;
            case 'no-project':
                syncStopped(`Overleaf のプロジェクト一覧に ${projectName} がありません（一覧を取れなかった可能性もある。ネットワークを確かめて、少し待ってやり直してください）`);
                return false;
        }

        syncLog(`resync (${reason}): ${serverName} のログインと Cookie は有効です`);

        const registration = await ensureLocalReplicaRegistered(context, serverName, projectId, projectName);
        if (registration==='skipped') {
            syncStopped(`${projectName} に Local Replica の登録がありません。設定 overleaf-workshop.localReplica.autoRegisterPath を入れるか、手で登録してください`);
            return false;
        }

        syncLog(`resync (${reason}): ウィンドウを読み込み直して、つなぎ直します（replica は Overleaf の内容に合わせ直します。違っていた手元のファイルは上書きの前に控えを残します）`);
        // 読み込み直すとこの拡張機能も止まり、コマンドは Canceled で終わる（失敗ではない）ので待たない
        vscode.commands.executeCommand('workbench.action.reloadWindow').then(undefined, () => {});
        return true;
    } catch (error) {
        syncLog(`resync (${reason}): 失敗しました: ${describeError(error)}`);
        return false;
    } finally {
        resyncing = false;
    }
}

/**
 * ログインしたあと: このウィンドウがそのサーバーの replica で、自動登録が有効なら、同期をやり直す
 */
export async function onLoggedIn(context: vscode.ExtensionContext, serverName: string) {
    syncLog(`login: ${serverName} にログインしました`);
    if (!autoRegisterPath()) { return; }
    const settings = await LocalReplicaSCMProvider.readSettings();
    if (!settings?.uri || parseUri(vscode.Uri.parse(settings.uri)).serverName!==serverName) { return; }
    await resyncLocalReplica(context, 'after login');
}
