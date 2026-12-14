import * as vscode from 'vscode';
import * as lang from './language';
import { Controller } from './controller';
import { analyzeDocumentContent, analyzeDocumentContent2 } from './document-controller';

/**
 * A controller subclass that handles files in workspaces.
 */
export class WorkspaceController extends Controller<Promise<lang.FileParseData | undefined>> implements
    vscode.WorkspaceSymbolProvider {

    // private readonly diagnosticCollection = vscode.languages.createDiagnosticCollection('spec-command.workspace');
    private readonly tokenSources = new Map<string, vscode.CancellationTokenSource>();

    public dictionaryController: Controller<lang.ParseResult> | undefined;
    public documentController: Controller<lang.ParseResult> | undefined;

    public readonly coreParseReady: Promise<void>;


    /** Returns the parse results for files in the workspace foleers but not open.  */
    public get filteredParseResults(): ReadonlyMap<string, Promise<lang.FileParseData | undefined>> {
        if (this.documentController) {
            const newParseResults = new Map(this._parseResults);
            for (const uriString of this.documentController.filteredParseResults.keys()) {
                newParseResults.delete(uriString);
            }
            return newParseResults;
        } else {
            return this._parseResults;
        }
    }

    constructor(context: vscode.ExtensionContext) {
        super(context);

        // const fileDidCreateListener = async (event: vscode.FileCreateEvent) => { };

        /** Handle `onDidRenameFiles` events. */
        const fileDidRenameListener = async (event: vscode.FileRenameEvent) => {
            const filesInWorkspaces = await findFilesInWorkspaces();
            let oldUriStrings: string[] | undefined;
            let newUriStrings: string[] | undefined;

            for (const { oldUri, newUri } of event.files) {
                const stat = await vscode.workspace.fs.stat(newUri);
                if (stat.type === vscode.FileType.File) {
                    oldUriStrings = [oldUri.toString()];
                    if (filesInWorkspaces.has(newUri.toString())) {
                        newUriStrings = [newUri.toString()];
                    }
                } else if (stat.type === vscode.FileType.Directory) {
                    const oldDir = oldUri.toString() + '/';
                    oldUriStrings = [...this.parseResults.keys()].filter(uriString => uriString.startsWith(oldDir));
                    const newDir = newUri.toString() + '/';
                    newUriStrings = [...filesInWorkspaces].filter(uriString => uriString.startsWith(newDir));
                }
            }

            this.reflectFileOperations(oldUriStrings, newUriStrings);
        };

        /** Handle `onWillDeleteFiles` events. */
        const fileWillDeleteListener = async (event: vscode.FileWillDeleteEvent) => {
            for (const oldUri of event.files) {
                const promise = vscode.workspace.fs.stat(oldUri).then(stat => {
                    let oldUriStrings: string[] | undefined;
                    if (stat.type === vscode.FileType.File) {
                        oldUriStrings = [oldUri.toString()];
                    } else if (stat.type === vscode.FileType.Directory) {
                        const oldDir = oldUri.toString() + '/';
                        oldUriStrings = [...this.parseResults.keys()].filter(uriString => uriString.startsWith(oldDir));
                    }
                    this.reflectFileOperations(oldUriStrings);
                });
                event.waitUntil(promise);
            }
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
            // vscode.workspace.onDidCreateFiles(fileDidCreateListener),
            vscode.workspace.onDidRenameFiles(fileDidRenameListener),
            vscode.workspace.onWillDeleteFiles(fileWillDeleteListener),
            vscode.workspace.onDidChangeConfiguration(configurationDidChangeListener),
            vscode.workspace.onDidChangeWorkspaceFolders(workspaceFoldersDidChangeListener),

            // Register providers.
            vscode.languages.registerWorkspaceSymbolProvider(this),

            // // Register diagnostic collection.
            // this.diagnosticCollection,
        );

        // Asynchronously parse all files in the workspace folders.
        this.coreParseReady = this.parseAllFiles();
    }

    // Override the method in the base class to provide custom descriptions for completion items.
    // For symbols defined in a file in the workspace, it returns the relative path.
    protected override getCompletionItemLabelDescription(uriString: string): string | undefined {
        if (uriString === lang.ACTIVE_FILE_URI) {
            return 'local';
        } else {
            return vscode.workspace.asRelativePath(vscode.Uri.parse(uriString));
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

            const uri = vscode.Uri.parse(uriString);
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
     * Update the database.
     * @param oldUriStrings An iterable collection of file URIs of which metadata will be removed.
     * @param newUriStrings An iterable collection of file URIs of which metadata will be created. The file should be filtered beforehand.
     */
    private reflectFileOperations(oldUriStrings?: Iterable<string>, newUriStrings?: Iterable<string>) {
        // Clear data for old URIs.
        if (oldUriStrings) {
            for (const oldUriString of oldUriStrings) {
                this._parseResults.delete(oldUriString);
                // this.diagnosticCollection.delete(vscode.Uri.parse(oldUriString));
            }
        }

        // Parse files and store reference information for new URIs.
        // Do nothing for opened document files because they are handled by
        // `onDidOpenTextDocument` and `onDidCloseTextDocument` events.
        if (newUriStrings) {
            this.parseMultipleFiles(newUriStrings, false);
        }
    }

    /** Reparse all files in the workspace folders. */
    public async parseAllFiles(): Promise<void> {
        const filesInWorkspaces = await findFilesInWorkspaces();

        // Clear data.
        this._parseResults.clear();
        // this.diagnosticCollection.clear();

        // Parse files in workspace folders.
        return this.parseMultipleFiles(filesInWorkspaces, true);
    }

    /**
     * Subroutine to parse the contents of multiple files specified by URIs.
     */
    private parseMultipleFiles(uriStrings: Iterable<string>, includeFilesInEditor: boolean) {

        // type SessionContainer = {
        //     result: Promise<lang.FileParseData | undefined>,
        //     diagnosticRules: lang.DiagnosticRules | undefined,
        //     tokenSource?: vscode.CancellationTokenSource | undefined
        // };
        // const updatedSessionMap: Map<string, SessionContainer> = new Map();

        const documentResults = this.documentController?.parseResults ?? new Map<string, lang.ParseResult>();

        // Run workspace-independent analysis (IOW, analysis that does not use symbols defined in other files).
        for (const uriString of uriStrings) {
            const uri = vscode.Uri.parse(uriString);
            const diagnose = vscode.workspace.getConfiguration('spec-command.workspace', uri).get<boolean>('diagnoseProblems', false);
            const diagnosticRules = diagnose ? vscode.workspace.getConfiguration('spec-command.problems', uri).get('rules', lang.defaultDiagnosticRules) : undefined;

            // If the previous session for a file is still runnning, cancel it.
            this.tokenSources.get(uriString)?.cancel();

            // Create a new update session and start to analyze.
            let result: Promise<lang.FileParseData | undefined>;
            if (documentResults.has(uriString)) {
                result = Promise.resolve(documentResults.get(uriString));
            } else {
                const tokenSource = new vscode.CancellationTokenSource();
                this.tokenSources.set(uriString, tokenSource);
                result = analyzeContentOfUri(uri, diagnosticRules, false, tokenSource.token).finally(() => {
                    tokenSource.dispose();
                    this.tokenSources.delete(uriString);
                });
            }
            this._parseResults.set(uriString, result);
            // updatedSessionMap.set(uriString, { result, diagnosticRules, tokenSource });
        }

        // // Run analysis that uses symbols in other files.
        // // First, wait for completion of workspace-independent analysis.
        // // let settledResults = await Prom ise.allSettled([...updatedSessionMap.values()].map(session => session.result));
        // // settledResults = settledResults.filter(settledResult => settledResult.status === 'fulfilled');
        // const referenceBooks = await this.mergedReferenceBooks();

        // for (const [uriString, container] of updatedSessionMap) {
        //     const uri = vscode.Uri.parse(uriString);
        //     const result = await container.result;
        //     if (result) {
        //         const diagnostics = analyzeDocumentContent2(result, container.diagnosticRules, referenceBooks, container.tokenSource?.token);
        //         this.diagnosticCollection.set(uri, diagnostics);
        //     } else {
        //         this.diagnosticCollection.set(uri, []);
        //     }
        // }
    }

    /**
     * Asynchronously obtain an array of reference books of both built-in
     * symbols and those defined in files.     
     * @returns Thenable that resolves to an array of reference books.
     */
    private async mergedReferenceBooks() {
        const refBooks: lang.ReferenceBook[] = [];
        // dictionaryParseSessionMap is set after the constructor is called, so it is safe to use the non-null assertion operator.
        const promises = [
            ...this.filteredParseResults.values(),
            ...(this.dictionaryController?.filteredParseResults.values() ?? []),
            ...(this.documentController?.filteredParseResults.values() ?? []),
        ];

        const settledResults = await Promise.allSettled(promises);
        for (const settledResult of settledResults) {
            if (settledResult.status === 'fulfilled' && settledResult.value) {
                refBooks.push(settledResult.value.refBook);
            }
        }
        return refBooks;
    }
}

/**
 * Get the URIs of supported files in workspace folders.
 * 
 * @returns Thenable that resolves to a set of URI strings.
 */
export async function findFilesInWorkspaces() {
    const workspaceFolders = vscode.workspace.workspaceFolders;
    const uriStringSet = new Set<string>();

    if (workspaceFolders) {
        for (const workspaceFolder of workspaceFolders) {
            // Refer to `files.associations` configuration property.
            const associations: Record<string, string> = Object.assign(
                { '*.mac': 'spec-command' },
                vscode.workspace.getConfiguration('files', workspaceFolder).get<Record<string, string>>('associations')
            );

            for (const [key, value] of Object.entries(associations)) {
                const inclusivePattern = new vscode.RelativePattern(workspaceFolder, (key.includes('/') ? key : `**/${key}`));
                if (value === 'spec-command') {
                    for (const uri of await vscode.workspace.findFiles(inclusivePattern)) {
                        uriStringSet.add(uri.toString());
                    }
                } else {
                    for (const uri of await vscode.workspace.findFiles(inclusivePattern)) {
                        uriStringSet.delete(uri.toString());
                    }
                }
            }
            const excludePatterns = vscode.workspace.getConfiguration('spec-command.workspace', workspaceFolder).get<string[]>('exclude', []);
            for (const excludePattern of excludePatterns) {
                const excludeUris = await vscode.workspace.findFiles(new vscode.RelativePattern(workspaceFolder, excludePattern));
                // It seems `Set.prototype.difference()` is not available at the moment.
                for (const excludeUri of excludeUris) {
                    uriStringSet.delete(excludeUri.toString());
                }
            }
        }
    }
    return uriStringSet;
}

async function analyzeContentOfUri(uri: vscode.Uri, diagnosticRules: lang.DiagnosticRules | undefined, isInEditor: boolean, token: vscode.CancellationToken): Promise<lang.FileParseData | undefined> {
    const uint8Array = await vscode.workspace.fs.readFile(uri);
    if (token.isCancellationRequested) { return undefined; }
    const content = await vscode.workspace.decode(uint8Array, { uri });
    if (token.isCancellationRequested) { return undefined; }

    return analyzeDocumentContent(content, diagnosticRules, isInEditor);
}

