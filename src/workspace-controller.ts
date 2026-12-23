import * as vscode from 'vscode';
import * as lang from './language';
import { Controller } from './controller';
import { DocumentController, analyzeDocumentContent } from './document-controller';

/**
 * A controller subclass that handles files in workspaces.
 */
export class WorkspaceController extends Controller<Promise<lang.FileParseData | undefined>> implements
    vscode.WorkspaceSymbolProvider,
    vscode.Disposable {

    private readonly tokenSources = new Map<string, vscode.CancellationTokenSource>();

    // public dictionaryController: Controller<lang.ParseResult> | undefined;
    public documentController: DocumentController | undefined;

    private _coreParseReady: Promise<void> | undefined;
    public get coreParseReady(): Promise<void> | undefined {
        return this._coreParseReady;
    }

    constructor(context: vscode.ExtensionContext) {
        super(context);

        // const fileDidCreateListener = async (event: vscode.FileCreateEvent) => { };

        /** Handle `onDidCreateFiles` events. */
        const fileDidCreateListener = async (event: vscode.FileCreateEvent) => {
            const workspaceFiles = await filesInWorkspaceFolders();
            for (const newUri of event.files) {
                let newUriStrings: string[];
                const stat = await vscode.workspace.fs.stat(newUri);
                if (stat.type === vscode.FileType.File) {
                    newUriStrings = workspaceFiles.has(newUri.toString()) ? [newUri.toString()] : [];
                } else if (stat.type === vscode.FileType.Directory) {
                    const newDir = newUri.toString() + newUri.toString().endsWith('/') ? '' : '/';
                    newUriStrings = [...workspaceFiles].filter(uriString => uriString.startsWith(newDir));
                } else {
                    continue;
                }
                this.reflectFileOperations(undefined, newUriStrings);
            }
        };

        /** Handle `onDidRenameFiles` events. */
        const fileDidRenameListener = async (event: vscode.FileRenameEvent) => {
            const workspaceFiles = await filesInWorkspaceFolders();

            for (const { oldUri, newUri } of event.files) {
                let oldUriStrings: string[];
                let newUriStrings: string[];
                const stat = await vscode.workspace.fs.stat(newUri);
                if (stat.type === vscode.FileType.File) {
                    oldUriStrings = [oldUri.toString()];
                    newUriStrings = workspaceFiles.has(newUri.toString()) ? [newUri.toString()] : [];
                } else if (stat.type === vscode.FileType.Directory) {
                    const oldDir = oldUri.toString() + oldUri.toString().endsWith('/') ? '' : '/';
                    const newDir = newUri.toString() + newUri.toString().endsWith('/') ? '' : '/';
                    oldUriStrings = [...this.parseResults.keys()].filter(uriString => uriString.startsWith(oldDir));
                    newUriStrings = [...workspaceFiles].filter(uriString => uriString.startsWith(newDir));
                } else {
                    continue;
                }
                this.reflectFileOperations(oldUriStrings, newUriStrings);
            }
        };

        /** Handle `onWillDeleteFiles` events. */
        const fileWillDeleteListener = (event: vscode.FileWillDeleteEvent) => {
            const promises = event.files.map(oldUri => {
                return vscode.workspace.fs.stat(oldUri).then(stat => {
                    let oldUriStrings: string[];
                    if (stat.type === vscode.FileType.File) {
                        oldUriStrings = [oldUri.toString()];
                    } else if (stat.type === vscode.FileType.Directory) {
                        const oldDir = oldUri.toString() + oldUri.toString().endsWith('/') ? '' : '/';
                        oldUriStrings = [...this.parseResults.keys()].filter(uriString => uriString.startsWith(oldDir));
                    } else {
                        return;
                    }
                    this.reflectFileOperations(oldUriStrings, undefined);
                });
            });
            event.waitUntil(Promise.all(promises));
        };

        /** Handle `onDidChangeConfiguration` events. */
        const configurationDidChangeListener = (event: vscode.ConfigurationChangeEvent) => {
            if (
                event.affectsConfiguration('spec-command.workspace') ||
                event.affectsConfiguration('files.associations') ||
                event.affectsConfiguration('files.encoding') ||
                event.affectsConfiguration('spec-command.problems.rules')
            ) {
                this.parseAllFiles();
            }
        };

        /** Handle `onDidChangeWorkspaceFolders` events. */
        const workspaceFoldersDidChangeListener = (event: vscode.WorkspaceFoldersChangeEvent) => {
            this.parseAllFiles();
        };

        // Register providers and event handlers.
        context.subscriptions.push(
            // Register event listeners.
            vscode.workspace.onDidCreateFiles(fileDidCreateListener),
            vscode.workspace.onDidCreateFiles(fileDidCreateListener),
            vscode.workspace.onDidRenameFiles(fileDidRenameListener),
            vscode.workspace.onWillDeleteFiles(fileWillDeleteListener),
            vscode.workspace.onDidChangeConfiguration(configurationDidChangeListener),
            vscode.workspace.onDidChangeWorkspaceFolders(workspaceFoldersDidChangeListener),

            // Register providers.
            vscode.languages.registerWorkspaceSymbolProvider(this),

            // Register other disposable objects to be disposed when the extension is deactivated.
            this,
        );

        // Asynchronously parse all files in the workspace folders.
        this.parseAllFiles();
    }

    /** Returns the parse results for files in the workspace foleers but not open.  */
    public override filteredParseResults(_document?: vscode.TextDocument, _position?: vscode.Position): ReadonlyMap<string, Promise<lang.FileParseData | undefined>> {
        if (this.documentController) {
            const newResults = new Map(this.parseResults);
            for (const uriString of this.documentController.parseResults.keys()) {
                newResults.delete(uriString);
            }
            return newResults;
        } else {
            return this.parseResults;
        }
    }

    // Override the method in the base class to provide custom descriptions for completion items.
    // For symbols defined in a file in the workspace, it returns the relative path.
    protected override getCompletionItemLabelDescription(uriString: string): string | undefined {
        if (uriString === lang.ACTIVE_FILE_URI) {
            return 'local';
        } else {
            return vscode.workspace.asRelativePath(vscode.Uri.parse(uriString, true));
        }
    }

    // Override the method in the base class to provide short text on hover and resolved completion items.
    protected override getSignatureComment(categoryLabel: string, _uriString: string): string {
        return `user-defined ${categoryLabel}`;
    }

    // Required implementation of `vscode.WorkspaceSymbolProvider`.
    // This function looks for all symbol definitions that matched with `query` from the workspace.
    public async provideWorkspaceSymbols(query: string, token: vscode.CancellationToken): Promise<vscode.SymbolInformation[] | undefined> {
        // Quit when the query is not empty and contains characters not allowed in an identifier.
        if (!/^[a-zA-Z0-9_]*$/.test(query)) { return; }

        // Create a regular expression that filters symbols from `query`.
        // e.g., 'abc' => /a.*b.*c/i
        // const regExp = new RegExp(query.replace(/(?=[_A-Z])/g, '.*'), 'i');
        const regExp = new RegExp(query.split('').join('.*'), 'i');

        // Collect symbols defined in workspaces.
        const symbols: vscode.SymbolInformation[] = [];
        for (const [uriString, result] of this.parseResults.entries()) {
            // Skip storage for local variables.
            if (uriString === lang.ACTIVE_FILE_URI) { continue; }

            const uri = vscode.Uri.parse(uriString, true);
            const refBook = (await result)?.refBook;
            if (token.isCancellationRequested) { return; }

            // Skip if symbol is not found in the file.
            if (refBook === undefined) { continue; }

            // Find all items from each storage.
            for (const [identifier, refItem] of refBook.entries()) {
                if ((query.length === 0 || regExp.test(identifier)) && refItem.location) {
                    const name = (refItem.category === 'function') ? identifier + '()' : identifier;
                    const location = new vscode.Location(uri, lang.convertRange(refItem.location));
                    const symbolKind = lang.getSymbolKindForCategory(refItem.category);
                    symbols.push(new vscode.SymbolInformation(name, symbolKind, '', location));
                }
            }
        }
        return symbols;
    }

    /**
     * Required implementation of `vscode.Disposable`.
     * This method is called when the extension is deactivated.
     */
    public dispose(): void {
        for (const tokenSource of this.tokenSources.values()) {
            tokenSource.cancel();
            tokenSource.dispose();
        }
        this.tokenSources.clear();
    }

    /**
     * Update the database.
     * @param oldUriStrings An iterable collection of file URIs of which metadata will be removed.
     * @param newUriStrings An iterable collection of file URIs of which metadata will be created. The file should be filtered beforehand.
     */
    private reflectFileOperations(oldUriStrings: readonly string[] | undefined, newUriStrings: readonly string[] | undefined) {
        // Clear data for old URIs.
        if (oldUriStrings !== undefined) {
            for (const oldUriString of oldUriStrings) {
                this.parseResults.delete(oldUriString);
                // this.diagnosticCollection.delete(vscode.Uri.parse(oldUriString, true));
            }
        }

        // Parse files and store reference information for new URIs.
        // Do nothing for opened document files because they are handled by
        // `onDidOpenTextDocument` and `onDidCloseTextDocument` events.
        if (newUriStrings !== undefined) {
            this.parseMultipleFiles(newUriStrings);
        }
    }

    /** Reparse all files in the workspace folders. */
    public async parseAllFiles() {
        let resolveCoreParseReady!: () => void;
        this._coreParseReady = new Promise<void>(resolve => {
            resolveCoreParseReady = resolve;
        });

        const workspaceFiles = await filesInWorkspaceFolders();

        // Clear data.
        this.parseResults.clear();

        // Parse files in workspace folders.
        this.parseMultipleFiles([...workspaceFiles]);
        resolveCoreParseReady();
    }

    /**
     * Subroutine to parse the contents of multiple files specified by URIs.
     */
    private parseMultipleFiles(uriStrings: readonly string[]) {
        const documentResults = this.documentController?.parseResults;

        async function parseContentOfUri(uri: vscode.Uri, token: vscode.CancellationToken) {
            const uint8Array = await vscode.workspace.fs.readFile(uri);
            if (token.isCancellationRequested) { return undefined; }
            const content = await vscode.workspace.decode(uint8Array, { uri });
            if (token.isCancellationRequested) { return undefined; }
            return analyzeDocumentContent(content, undefined, false);
        }

        // Run workspace-independent analysis (IOW, analysis that does not use symbols defined in other files).
        for (const uriString of uriStrings) {
            const uri = vscode.Uri.parse(uriString, true);
            // const diagnose = vscode.workspace.getConfiguration('spec-command.workspace', uri).get<boolean>('diagnoseProblems', false);
            // const diagnosticRules = diagnose ? vscode.workspace.getConfiguration('spec-command.problems', uri).get('rules', lang.defaultDiagnosticRules) : undefined;
            // If the previous session for a file is still runnning, cancel it.
            const oldTokenSource = this.tokenSources.get(uriString);
            if (oldTokenSource !== undefined) {
                oldTokenSource.cancel();
                oldTokenSource.dispose();
                this.tokenSources.delete(uriString);
            }

            // Parse the file content and store the result in the database.
            // If the file is already opened in the editor, use the parse 
            // result from the document controller.
            let fileData: lang.FileParseData | undefined;
            if ((fileData = documentResults?.get(uriString)) !== undefined) {
                this.parseResults.set(uriString, Promise.resolve(fileData));
            } else {
                const newTokenSource = new vscode.CancellationTokenSource();
                this.tokenSources.set(uriString, newTokenSource);

                const result = parseContentOfUri(uri, newTokenSource.token).catch(error => {
                    if (!newTokenSource.token.isCancellationRequested) {
                        console.error(`Error parsing file ${uri}:`, error);
                    }
                    return undefined;
                }).finally(() => {
                    if (this.tokenSources.get(uriString) === newTokenSource) {
                        this.tokenSources.delete(uriString);
                    }
                    newTokenSource.dispose();
                });
                this.parseResults.set(uriString, result);
            }
        }
    }
}

/**
 * Get the URIs of supported files in workspace folders.
 * 
 * @returns Thenable that resolves to a set of URI strings.
 */
async function filesInWorkspaceFolders(): Promise<Set<string>> {
    const workspaceFolders = vscode.workspace.workspaceFolders;
    const uriStrings = new Set<string>();

    if (workspaceFolders === undefined) { return uriStrings; }

    for (const workspaceFolder of workspaceFolders) {
        // Refer to `files.associations` configuration property.
        const associations: Record<string, string> = Object.assign(
            { '*.mac': 'spec-command' },
            vscode.workspace.getConfiguration('files', workspaceFolder).get<Record<string, string>>('associations')
        );

        for (const [pattern, language] of Object.entries(associations)) {
            const globPattern = new vscode.RelativePattern(workspaceFolder, pattern.includes('/') ? pattern : `**/${pattern}`);
            if (language === 'spec-command') {
                for (const uri of await vscode.workspace.findFiles(globPattern)) {
                    uriStrings.add(uri.toString());
                }
            } else {
                for (const uri of await vscode.workspace.findFiles(globPattern)) {
                    uriStrings.delete(uri.toString());
                }
            }
        }
        const excludes = vscode.workspace.getConfiguration('spec-command.workspace', workspaceFolder).get<string[]>('exclude', []);
        for (const pattern of excludes) {
            const globPattern = new vscode.RelativePattern(workspaceFolder, pattern);
            // It seems `Set.prototype.difference()` is not available at the moment.
            for (const uri of await vscode.workspace.findFiles(globPattern)) {
                uriStrings.delete(uri.toString());
            }
        }
    }
    return uriStrings;
}
