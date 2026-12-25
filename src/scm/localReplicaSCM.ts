import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as DiffMatchPatch from 'diff-match-patch';
import { minimatch } from 'minimatch';
import { BaseSCM, CommitItem, SettingItem } from ".";
import { VirtualFileSystem, parseUri } from '../core/remoteFileSystemProvider';
import { syncLog, describeError } from '../utils/syncLog';

const IGNORE_SETTING_KEY = 'ignore-patterns';

// [local] 新しく作ったファイルのうち、Overleaf に自動で上げるもの（設定 overleaf-workshop.localReplica.uploadNewFilePatterns）。
// 空なら元どおりすべて上げる。既にあるファイルの保存（Ctrl+S）と削除はこの設定に関係なく上がる
function shouldUploadNewFile(relPath: string): boolean {
    const patterns = vscode.workspace.getConfiguration('overleaf-workshop').get<string[]>('localReplica.uploadNewFilePatterns', []);
    if (patterns.length === 0) { return true; }
    return patterns.some(p => minimatch(relPath, p, { nocase: true }));
}

type FileCache = {date:number, hash:number};

/**
 * Returns a hash code from a string
 * @param  {String} str The string to hash.
 * @return {Number}    A 32bit integer
 * @see http://werxltd.com/wp/2010/05/13/javascript-implementation-of-javas-string-hashcode-method/
 */
function hashCode(content?: Uint8Array): number {
    if (content===undefined) { return -1; }
    const str = new TextDecoder().decode(content);

    let hash = 0;
    for (let i = 0, len = str.length; i < len; i++) {
        const chr = str.charCodeAt(i);
        hash = (hash << 5) - hash + chr;
        hash |= 0; // Convert to 32bit integer
    }
    return hash;
}

/**
 * A SCM which tracks exact the changes from the vfs.
 * It keeps no history versions.
 */
export class LocalReplicaSCMProvider extends BaseSCM {
    public static readonly label = vscode.l10n.t('Local Replica');

    public readonly iconPath: vscode.ThemeIcon = new vscode.ThemeIcon('folder-library');

    private bypassCache: Map<string, [FileCache,FileCache]> = new Map();
    private baseCache: {[key:string]: Uint8Array} = {};
    private vfsWatcher?: vscode.FileSystemWatcher;
    private localWatcher?: vscode.FileSystemWatcher;
    private ignorePatterns: string[] = [
        '**/.*',
        '**/.*/**',
        '**/*.aux',
        '**/__latexindent*',
        '**/*.bbl',
        '**/*.bcf',
        '**/*.blg',
        '**/*.fdb_latexmk',
        '**/*.fls',
        '**/*.git',
        '**/*.lof',
        '**/*.log',
        '**/*.lot',
        '**/*.out',
        '**/*.run.xml',
        '**/*.synctex(busy)',
        '**/*.synctex.gz',
        '**/*.toc',
        '**/*.xdv',
        '**/main.pdf',
        '**/output.pdf',
        // [local] 手元の pLaTeX / dvipdfmx のビルドの生成物
        '**/*.dvi',
        '**/*.xbb',
        '**/*.synctex',
    ];
    private recentCreates: Map<string, number> = new Map();
    private recentSaves: Map<string, number> = new Map();
    private pendingChanges: Map<string, NodeJS.Timeout> = new Map();

    constructor(
        protected readonly vfs: VirtualFileSystem,
        public readonly baseUri: vscode.Uri,
    ) {
        super(vfs, baseUri);
    }

    // [local] 登録の自動復元（replicaResync.ts）からも使うので public にした
    public static sanitizeProjectFolderName(projectName: string): string {
        let sanitized = projectName;
        if (process.platform==='win32') {
            sanitized = projectName
                .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
                .replace(/[. ]+$/g, '');
            if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(sanitized)) {
                sanitized = `${sanitized}_`;
            }
        } else {
            sanitized = projectName.replace(/[\/\x00]/g, '_');
        }
        if (sanitized==='' || sanitized==='.' || sanitized==='..') {
            sanitized = 'untitled-project';
        }
        return sanitized;
    }

    public static async validateBaseUri(uri: string, projectName?: string): Promise<vscode.Uri> {
        try {
            let baseUri = vscode.Uri.file(uri);
            const folderName = projectName===undefined ? undefined : LocalReplicaSCMProvider.sanitizeProjectFolderName(projectName);
            // check if the path exists
            try {
                const stat = await vscode.workspace.fs.stat(baseUri);
                if (stat.type!==vscode.FileType.Directory) {
                    throw new Error('Not a folder');
                }
                // check if the project name is included in the path
                if (folderName!==undefined && !baseUri.path.endsWith(`/${folderName}`)) {
                    baseUri = vscode.Uri.joinPath(baseUri, folderName);
                }
            } catch {
                // keep the baseUri as is
            }
            // try to create the folder with `mkdirp` semantics
            await vscode.workspace.fs.createDirectory(baseUri);
            await vscode.workspace.fs.stat(baseUri);
            return baseUri;
        } catch (error) {
            vscode.window.showErrorMessage( vscode.l10n.t('Invalid Path. Please make sure the absolute path to a folder with read/write permissions is used.') );
            return Promise.reject(error);
        }
    }

    public static async pathToUri(path: string): Promise<vscode.Uri | undefined> {
        const workspaceRoot = vscode.workspace.workspaceFolders?.[0].uri;
        if (workspaceRoot===undefined || workspaceRoot?.scheme!=='file') { return undefined; }

        const settingUri = vscode.Uri.joinPath(workspaceRoot, '.overleaf/settings.json');
        try {
            await vscode.workspace.fs.stat(settingUri);
            return vscode.Uri.joinPath(workspaceRoot, path);
        } catch (error) {
            return undefined;
        }
    }

    public static async uriToPath(uri: vscode.Uri): Promise<string | undefined> {
        const workspaceRoot = vscode.workspace.workspaceFolders?.[0].uri;
        if (workspaceRoot===undefined || workspaceRoot?.scheme!=='file') { return undefined; }

        const settingUri = vscode.Uri.joinPath(workspaceRoot, '.overleaf/settings.json');
        try {
            await vscode.workspace.fs.stat(settingUri);
            return uri.path.slice(workspaceRoot.path.length);
        } catch (error) {
            return undefined;
        }
    }

    public static async readSettings(): Promise<any | undefined> {
        const workspaceRoot = vscode.workspace.workspaceFolders?.[0].uri;
        if (vscode.workspace.workspaceFolders?.length!==1 || workspaceRoot?.scheme!=='file') { return undefined; }

        const settingUri = vscode.Uri.joinPath(workspaceRoot, '.overleaf/settings.json');
        try {
            await vscode.workspace.fs.stat(settingUri);
            const content = await vscode.workspace.fs.readFile(settingUri);
            return JSON.parse( new TextDecoder().decode(content) );
        } catch (error) {
            return undefined;
        }
    }

    private matchIgnorePatterns(path: string): boolean {
        const ignorePatterns = this.getSetting<string[]>(IGNORE_SETTING_KEY) || this.ignorePatterns;
        for (const pattern of ignorePatterns) {
            if (minimatch(path, pattern, {dot:true})) {
                return true;
            }
        }
        return false;
    }

    private setBypassCache(relPath: string, content?: Uint8Array, action?: 'push'|'pull') {
        const date = Date.now();
        const hash = hashCode(content);
        const cache = this.bypassCache.get(relPath) || [undefined,undefined];
        // update the push/pull cache
        if (action==='push') {
            cache[0] = {date, hash};
            cache[1] = cache[1] ?? {date, hash};
        } else if (action==='pull') {
            cache[1] = {date, hash};
            cache[0] = cache[0] ?? {date, hash};
        } else {
            cache[0] = {date, hash};
            cache[1] = {date, hash};
        }
        // write back to the cache
        this.bypassCache.set(relPath, cache as [FileCache,FileCache]);
    }

    private shouldPropagate(action: 'push'|'pull', relPath: string, content?: Uint8Array): boolean {
        // [local] 元の判定は、前に上げようとした内容と同じなら上げず、「最後に上げた内容 (cache[0])」と
        // 「最後に受け取った内容 (cache[1])」が食い違うと、500ms 以内でない限りずっと上げなかった。
        // 上げるのに一度失敗すると食い違ったままになり、Reload するまで保存が上がらなくなる。
        // 止めるのは、すでに同じ内容になっているとき（行ったり来たりの繰り返しを防ぐため）だけにする:
        //   push: Overleaf から最後に受け取った内容と同じなら上げない
        //   pull: 最後に受け取った内容と同じか、直前（5 秒以内）に自分で上げた内容と同じなら書かない
        const now = Date.now();
        const cache = this.bypassCache.get(relPath);
        if (cache) {
            const thisHash = hashCode(content);
            const skip = action==='push'
                ? cache[1].hash===thisHash
                : (cache[1].hash===thisHash || (cache[0].hash===thisHash && now-cache[0].date<5000));
            this.setBypassCache(relPath, content, action);
            return !skip;
        }
        this.setBypassCache(relPath, content, action);
        return true;
    }

    private async overwrite(root: string='/'): Promise<boolean|undefined> {
        return await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: vscode.l10n.t('Sync Files'),
            cancellable: true,
        }, async (progress, token) => {
            // breadth-first search for the files
            const files: [string,string][] = [];
            const queue: string[] = [root];
            while (queue.length!==0) {
                const nextRoot = queue.shift();
                const vfsUri = this.vfs.pathToUri(nextRoot!);
                const items = await vscode.workspace.fs.readDirectory(vfsUri);
                if (token.isCancellationRequested) { return undefined; }
                //
                for (const [name, type] of items) {
                    const relPath = nextRoot + name;
                    if (this.matchIgnorePatterns(relPath)) {
                        continue;
                    }
                    if (type === vscode.FileType.Directory) {
                        queue.push(relPath+'/');
                    } else {
                        files.push([name, relPath]);
                    }
                }
            }

            // [local] 手元の内容を Overleaf の内容で上書きすることを記録し、違っていたファイルは上書きの前に控えを残す
            syncLog(`overwrite: replica（${this.baseUri.fsPath}）を Overleaf の内容に合わせます（${files.length} 個。手元にしかない変更は上書きされます）`);
            const overwritten: string[] = [];
            let backupDir: string | undefined = undefined;

            // sync the files
            const total = files.length;
            for (let i=0; i<total; i++) {
                const [name, relPath] = files[i];
                const vfsUri = this.vfs.pathToUri(relPath);
                if (token.isCancellationRequested) { return false; }
                progress.report({increment: 100/total, message: relPath});
                //
                const baseContent = this.baseCache[relPath];
                const localContent = await this.readFile(relPath);
                const remoteContent = await vscode.workspace.fs.readFile(vfsUri);
                if (baseContent===undefined || localContent===undefined) {
                    if (localContent!==undefined && Buffer.compare(Buffer.from(localContent), Buffer.from(remoteContent))!==0) {
                        backupDir = backupDir ?? this.makeOverwriteBackupDir();
                        overwritten.push(relPath);
                        syncLog(`  overwrite ${relPath}: 手元の内容と Overleaf の内容が違うので、Overleaf の内容で上書きします${backupDir ? `（手元の版の控え: ${path.join(backupDir, relPath)}）` : ''}`);
                        if (backupDir) { this.backupLocalFile(backupDir, relPath, localContent); }
                    }
                    this.setBypassCache(relPath, remoteContent);
                    await this.writeFile(relPath, remoteContent);
                } else {
                    const dmp = new DiffMatchPatch();
                    const baseContentStr = new TextDecoder().decode(baseContent);
                    const localContentStr = new TextDecoder().decode(localContent);
                    const remoteContentStr = new TextDecoder().decode(remoteContent);
                    // merge local and remote changes
                    const localPatches = dmp.patch_make( baseContentStr, localContentStr );
                    const remotePatches = dmp.patch_make( baseContentStr, remoteContentStr );
                    const [mergedContentStr, _results] = dmp.patch_apply( remotePatches, localContentStr );
                    // write the merged content to local
                    const mergedContent = new TextEncoder().encode(mergedContentStr);
                    await this.writeFile(relPath, mergedContent);
                    // write the merged content to remote
                    if (localPatches.length!==0) {
                        await vscode.workspace.fs.writeFile(vfsUri, mergedContent);
                    }
                }
            }

            syncLog(`overwrite: 終わりました（Overleaf の内容で上書きしたファイル ${overwritten.length} 個${overwritten.length ? `: ${overwritten.join(', ')}` : ''}）`);
            return true;
        });
    }

    /**
     * [local] 上書きされる手元のファイルの控えを置くフォルダ（同期の記録のファイルと同じフォルダの overleaf_overwritten/<日時>）。
     * 記録のファイルの設定が空か、控えのフォルダが replica の中になるときは控えを残さない（replica の中のファイルは Overleaf に上がる）
     */
    private makeOverwriteBackupDir(): string | undefined {
        const logFile = vscode.workspace.getConfiguration('overleaf-workshop').get<string>('localReplica.syncLogFile', '');
        if (!logFile) { return undefined; }
        const d = new Date();
        const pad = (n: number) => String(n).padStart(2, '0');
        const stamp = `${d.getFullYear()}${pad(d.getMonth()+1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
        const dir = path.join(path.dirname(logFile), 'overleaf_overwritten', stamp);
        const base = this.baseUri.fsPath.toLowerCase();
        if (dir.toLowerCase().startsWith(base + path.sep) || dir.toLowerCase()===base) { return undefined; }
        return dir;
    }

    private backupLocalFile(backupDir: string, relPath: string, content: Uint8Array) {
        try {
            const target = path.join(backupDir, relPath);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, content);
        } catch (error) {
            syncLog(`  overwrite ${relPath}: 控えを残せませんでした: ${describeError(error)}`);
        }
    }

    private bypassSync(action:'push'|'pull', type:'update'|'delete', relPath: string, content?: Uint8Array): boolean {
        // bypass ignore files
        if (this.matchIgnorePatterns(relPath)) {
            if (action==='push') { syncLog(`  push skipped (ignore pattern) ${relPath}`); }
            return true;
        }
        // synchronization propagation check
        if (!this.shouldPropagate(action, relPath, content)) {
            if (action==='push') { syncLog(`  push skipped (same content) ${relPath}`); }
            return true;
        }
        if (action==='push') { syncLog(`  push ${type} ${relPath}`); }
        // otherwise, log the synchronization
        console.log(`${new Date().toLocaleString()} [${action}] ${type} "${relPath}"`);
        return false;
    }

    private async applySync(action:'push'|'pull', type: 'update'|'delete', relPath:string, fromUri: vscode.Uri, toUri: vscode.Uri) {
        this.status = {status: action, message: `${type}: ${relPath}`};

        await (async () => {
            if (type==='delete') {
                const newContent = undefined;
                if (this.bypassSync(action, type, relPath, newContent)) { return; }
                delete this.baseCache[relPath];
                await vscode.workspace.fs.delete(toUri, {recursive:true});
            } else {
                const stat = await vscode.workspace.fs.stat(fromUri);
                if (stat.type===vscode.FileType.Directory) {
                    const newContent = new Uint8Array();
                    if (this.bypassSync(action, type, relPath, newContent)) { return; }
                    await vscode.workspace.fs.createDirectory(toUri);
                }
                else if (stat.type===vscode.FileType.File) {
                    try {
                        const newContent = await vscode.workspace.fs.readFile(fromUri);
                        if (this.bypassSync(action, type, relPath, newContent)) { return; }
                        await vscode.workspace.fs.writeFile(toUri, newContent);
                        this.baseCache[relPath] = newContent;
                        if (action==='push') { await vscode.workspace.fs.readFile(toUri); } // update remote cache
                    } catch (error) {
                        console.error(error);
                        // [local] push の失敗は「Overleaf に上がっていない」とはっきり書く
                        syncLog(`  ${action} failed ${relPath}${action==='push' ? '（Overleaf に上がっていません）' : '（手元に書けていません）'}: ${describeError(error)}`);
                    }
                }
                else {
                    console.error(`Unknown file type: ${stat.type}`);
                }
            }
        })();

        this.status = {status: 'idle', message: ''};
    }

    private async syncFromVFS(vfsUri: vscode.Uri, type: 'update'|'delete') {
        const {pathParts} = parseUri(vfsUri);
        pathParts.at(-1)==='' && pathParts.pop(); // remove the last empty string
        const relPath = ('/' + pathParts.join('/'));
        const localUri = vscode.Uri.joinPath(this.baseUri, relPath);
        this.applySync('pull', type, relPath, vfsUri, localUri);
    }

    private async syncToVFS(localUri: vscode.Uri, type: 'update'|'delete') {
        // get relative path to baseUri
        const basePath = this.baseUri.path;
        const relPath = localUri.path.slice(basePath.length);
        const vfsUri = this.vfs.pathToUri(relPath);
        syncLog(`syncToVFS ${type} ${relPath}`);
        this.applySync('push', type, relPath, localUri, vfsUri);
    }

    /**
     * [local] 手元で新しく作られたファイルを上げる（VS Code の見張りと Node の fs.watch の両方から呼ばれる）。
     * 同じファイルを 5 秒以内に二重に上げない。uploadNewFilePatterns に当てはまらないものは上げない
     */
    private onLocalCreated(source: string, localUri: vscode.Uri) {
        const key = localUri.path.toLowerCase();
        const now = Date.now();
        const last = this.recentCreates.get(key);
        const duplicate = last!==undefined && now-last<5000;
        syncLog(`create(${source}) ${localUri.fsPath}${duplicate ? ' (skip: duplicate)' : ''}`);
        if (duplicate) { return; }
        this.recentCreates.set(key, now);
        const relPath = localUri.path.slice(this.baseUri.path.length);
        if (!shouldUploadNewFile(relPath)) {
            syncLog(`  push skipped (not in upload list) ${relPath}`);
            return;
        }
        // [local] 一時ファイルを作って名前を変える書き換え（Claude の Edit など）では、「作成」と「変更」の知らせが
        // 両方来て、同時に 2 回上げて 1 回が失敗していた。変更と同じ待ち合わせに入れて 1 回だけ上げる
        this.schedulePush(localUri);
    }

    /**
     * [local] VS Code の見張りの予備として Node の fs.watch でも見張る。
     * 作成日時が 15 秒以内のファイル（新しく作られたもの）だけを扱い、外からの書き換えは上げない
     */
    private startNodeWatcher(): vscode.Disposable {
        const root = this.baseUri.fsPath;
        try {
            const watcher = fs.watch(root, { recursive: true }, (eventType, filename) => {
                if (eventType!=='rename' || !filename) { return; }
                const full = path.join(root, filename.toString());
                setTimeout(() => {
                    fs.stat(full, (err, st) => {
                        if (err || !st.isFile()) { return; }
                        if (Date.now() - st.birthtimeMs > 15000) { return; }
                        this.onLocalCreated('fs.watch', vscode.Uri.file(full));
                    });
                }, 1500); // 書き終わるのを待つ
            });
            syncLog(`fs.watch started: ${root}`);
            return { dispose: () => watcher.close() };
        } catch (error) {
            syncLog(`fs.watch failed: ${error}`);
            return { dispose: () => {} };
        }
    }

    /**
     * Push a saved document to the VFS.
     * Only fires for explicit user saves in the editor, not for external
     * file modifications (git, compilation tools, etc.).
     * This is the general fix for issues #299 and #323.
     */
    private onDocumentSaved(doc: vscode.TextDocument) {
        const docUri = doc.uri;
        // Only sync files within our baseUri (ensure path separator boundary)
        const basePath = this.baseUri.path.endsWith('/') ? this.baseUri.path : this.baseUri.path + '/';
        // [local] Windows ではドライブ文字の大文字・小文字（/C: と /c:）の違いで一致しないことがある
        const norm = (p: string) => process.platform==='win32' ? p.toLowerCase() : p;
        if (!norm(docUri.path).startsWith(norm(basePath))) { return; }
        this.recentSaves.set(docUri.path.toLowerCase(), Date.now());
        syncLog(`save ${docUri.fsPath}`);
        this.syncToVFS(docUri, 'update');
    }

    /**
     * [local] 外からの書き換え（Claude、git など）を上げる（syncOnFileChange が有効なときだけ呼ばれる）。
     * 直前（3 秒以内）にエディタで保存したファイルは onDocumentSaved で上げているので飛ばす
     */
    private onLocalChanged(localUri: vscode.Uri) {
        const relPath = localUri.path.slice(this.baseUri.path.length);
        if (relPath==='' || relPath==='/') { return; } // the replica folder itself
        if (this.matchIgnorePatterns(relPath)) { return; }
        if (!shouldUploadNewFile(relPath)) {
            syncLog(`change ${relPath}: skipped (not in upload list)`);
            return;
        }
        this.schedulePush(localUri);
    }

    /**
     * [local] 1 回の書き換えで知らせが 2 回以上来ることがある（同時に 2 回上げると失敗したり、
     * 差分が二重にかかったりする）ので、最後の知らせから 1 秒待って 1 回だけ上げる
     */
    private schedulePush(localUri: vscode.Uri) {
        const key = localUri.path.toLowerCase();
        const pending = this.pendingChanges.get(key);
        if (pending) { clearTimeout(pending); }
        this.pendingChanges.set(key, setTimeout(() => {
            this.pendingChanges.delete(key);
            const saved = this.recentSaves.get(key);
            if (saved!==undefined && Date.now()-saved<3000) { return; } // エディタの保存で上げ済み
            syncLog(`change ${localUri.fsPath}`);
            this.syncToVFS(localUri, 'update');
        }, 1000));
    }

    private async initWatch() {
        // write ".overleaf/settings.json" if not exist
        const settingUri = vscode.Uri.joinPath(this.baseUri, '.overleaf/settings.json');
        try {
            await vscode.workspace.fs.stat(settingUri);
        } catch (error) {
            await vscode.workspace.fs.writeFile(settingUri, Buffer.from(
                JSON.stringify({
                    'uri': this.vfs.origin.toString(),
                    'serverName': this.vfs.serverName,
                    'enableCompileNPreview': false,
                    'projectName': this.vfs.projectName,
                }, null, 4)
            ));
        }

        this.vfsWatcher = vscode.workspace.createFileSystemWatcher(
            new vscode.RelativePattern( this.vfs.origin, '**/*' )
        );
        this.localWatcher = vscode.workspace.createFileSystemWatcher(
            // [local] 元は文字列（this.baseUri.path）を渡していて、Windows では新しいファイルの作成に反応しなかった
            new vscode.RelativePattern( this.baseUri, '**/*' )
        );
        syncLog(`initWatch base=${this.baseUri.toString()}`);
        await this.overwrite();

        const syncOnFileChange = vscode.workspace
            .getConfiguration('overleaf-workshop.localReplica.syncOnFileChange')
            .get<boolean>('enabled', false);

        // [local] 元（#398）は、syncOnFileChange を有効にすると保存の見張りを外し、ファイルの変更の見張りだけにしていた。
        // ここでは保存の見張りは常に残し（どのファイルでも Ctrl+S で上がる）、有効なときは外からの書き換えも、
        // uploadNewFilePatterns に当てはまるファイルだけ上げる（ビルドの生成物などは上げない）。
        // エディタで保存したときは変更の見張りも反応するので、直前（3 秒以内）に保存したファイルは二重に上げない
        const saveListener = vscode.workspace.onDidSaveTextDocument(doc => this.onDocumentSaved(doc));
        const changeListener = syncOnFileChange
            ? this.localWatcher.onDidChange(uri => this.onLocalChanged(uri))
            : { dispose: () => {} };
        syncLog(`syncOnFileChange=${syncOnFileChange}`);

        return [
            // sync from vfs to local
            this.vfsWatcher.onDidChange(async uri => await this.syncFromVFS(uri, 'update')),
            this.vfsWatcher.onDidCreate(async uri => await this.syncFromVFS(uri, 'update')),
            this.vfsWatcher.onDidDelete(async uri => await this.syncFromVFS(uri, 'delete')),
            // sync from local to vfs: editor saves always; external changes when syncOnFileChange is enabled;
            // file creation and deletion via the file-system watchers
            saveListener,
            changeListener,
            this.localWatcher.onDidCreate(async uri => this.onLocalCreated('vscode', uri)),
            this.localWatcher.onDidDelete(async uri => { syncLog(`delete(vscode) ${uri.fsPath}`); await this.syncToVFS(uri, 'delete'); }),
            this.startNodeWatcher(),
        ];
    }

    writeFile(relPath: string, content: Uint8Array): Thenable<void> {
        const uri = vscode.Uri.joinPath(this.baseUri, relPath);
        return vscode.workspace.fs.writeFile(uri, content);
    }

    readFile(relPath: string): Thenable<Uint8Array|undefined> {
        const uri = vscode.Uri.joinPath(this.baseUri, relPath);
        return new Promise(async (resolve, reject) => {
            try {
                const content = await vscode.workspace.fs.readFile(uri);
                resolve(content);
            } catch (error) {
                resolve(undefined);
            }
        });
    }

    get triggers(): Promise<vscode.Disposable[]> {
        return this.initWatch().then((watches) => {
            if (this.vfsWatcher!==undefined && this.localWatcher!==undefined) {
                return [
                    this.vfsWatcher,
                    this.localWatcher,
                    ...watches,
                ];
            } else {
                return [];
            }
        });
    }

    public static get baseUriInputBox(): vscode.QuickPick<vscode.QuickPickItem> {
        const sep = require('path').sep;
        const inputBox = vscode.window.createQuickPick();
        inputBox.placeholder = vscode.l10n.t('e.g., /home/user/empty/local/folder');
        inputBox.value = require('os').homedir()+sep;
        // enable auto-complete
        inputBox.onDidChangeValue(async value => {
            try {
                // remove the last part of the path
                inputBox.busy = true;
                const path = value.split(sep).slice(0, -1).join(sep);
                const items = await vscode.workspace.fs.readDirectory( vscode.Uri.file(path) );
                const subDirs = items.filter( ([name, type]) => type===vscode.FileType.Directory )
                                    .filter( ([name, type]) => `${path}${sep}${name}`.startsWith(value) );
                inputBox.busy = false;
                // update the sub-directories
                if (subDirs.length!==0) {
                    const candidates = subDirs.map(([name, type]) => ({label:name, alwaysShow:true, picked:false}));
                    if (path!=='') {
                        candidates.unshift({label:'..', alwaysShow:true, picked:false});
                    }
                    inputBox.items = candidates;
                }
            }
            finally {
                inputBox.activeItems = [];
            }
        });
        inputBox.onDidAccept(() => {
            if (inputBox.activeItems.length!==0) {
                const selected = inputBox.selectedItems[0];
                const path = inputBox.value.split(sep).slice(0, -1).join(sep);
                inputBox.value = selected.label==='..'? path : `${path}${sep}${selected.label}${sep}`;
            }
        });
        return inputBox;
    }

    get settingItems(): SettingItem[] {
        return [
            // configure ignore patterns
            {
                label: vscode.l10n.t('Configure sync ignore patterns ...'),
                callback: async () => {
                    const ignorePatterns = (this.getSetting<string[]>(IGNORE_SETTING_KEY) || this.ignorePatterns).sort();
                    const quickPick = vscode.window.createQuickPick();
                    quickPick.ignoreFocusOut = true;
                    quickPick.title = vscode.l10n.t('Press Enter to add a new pattern, or click the trash icon to remove a pattern.');
                    quickPick.items = ignorePatterns.map(pattern => ({
                        label: pattern,
                        buttons: [{iconPath: new vscode.ThemeIcon('trash')}],
                    }));
                    // remove pattern when click the trash icon
                    quickPick.onDidTriggerItemButton(async ({item}) => {
                        const index = ignorePatterns.indexOf(item.label);
                        ignorePatterns.splice(index, 1);
                        await this.setSetting(IGNORE_SETTING_KEY, ignorePatterns);
                        quickPick.items = ignorePatterns.map(pattern => ({
                            label: pattern,
                            buttons: [{iconPath: new vscode.ThemeIcon('trash')}],
                        }));
                    });
                    // add new pattern when not exist
                    quickPick.onDidAccept(async () => {
                        if (quickPick.selectedItems.length===0) {
                            const pattern = quickPick.value;
                            if (pattern!=='') {
                                ignorePatterns.push(pattern);
                                await this.setSetting(IGNORE_SETTING_KEY, ignorePatterns);
                                quickPick.items = ignorePatterns.map(pattern => ({
                                    label: pattern,
                                    buttons: [{iconPath: new vscode.ThemeIcon('trash')}],
                                }));
                                quickPick.value = '';
                            }
                        }
                    });
                    // show the quick pick
                    quickPick.show();
                },
            },
        ];
    }

    list(): Iterable<CommitItem> { return []; }
    async apply(commitItem: CommitItem): Promise<void> { return Promise.resolve(); }
    syncFromSCM(commits: Iterable<CommitItem>): Promise<void> { return Promise.resolve(); }
}
