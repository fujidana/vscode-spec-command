import * as vscode from 'vscode';
import * as lang from './language';
import { Controller } from './controller';
import { SyntaxError, parse } from './parser';
import { collectReferences, traversePartially, traverseWholly, traverseForFurtherDiagnostics } from './traverser';
import { DictionaryController } from './dictionary-controller';
import { WorkspaceController } from './workspace-controller';
import type * as tree from './tree';

const AST_URI = 'spec-command://file/ast.json';

/**
 * A controller subclass that handles open documents.
 */
export class DocumentController extends Controller<lang.FileParseData> implements
    vscode.DefinitionProvider,
    vscode.ReferenceProvider,
    vscode.DocumentSymbolProvider,
    vscode.DocumentDropEditProvider,
    vscode.TextDocumentContentProvider,
    vscode.Disposable {

    private readonly diagnosticCollection = vscode.languages.createDiagnosticCollection('spec-commands');
    private readonly tokenSources: Map<string, vscode.CancellationTokenSource> = new Map();

    public dictionaryController: DictionaryController | undefined;
    public workspaceController: WorkspaceController | undefined;

    constructor(context: vscode.ExtensionContext) {
        super(context);

        /** Handle `spec-command.inspectSyntaxTree` command. */
        const inspectSyntaxTreeCallback = () => {
            const editor = vscode.window.activeTextEditor;
            if (editor && vscode.languages.match(lang.SELECTOR, editor.document)) {
                const uri = vscode.Uri.parse(AST_URI, true).with({
                    query: editor.document.uri.toString(),
                    fragment: editor.document.version.toString(),
                });
                vscode.window.showTextDocument(uri, { preview: false });
            }
        };

        /**  Hanble `onDidChangeTextDocument` events. */
        const textDocumentDidChangeListener = (event: vscode.TextDocumentChangeEvent) => {
            const document = event.document;
            if (vscode.languages.match(lang.SELECTOR, document) && document.uri.scheme !== 'git') {
                this.parseDocument(document, true);
            }
        };

        /** Handle `onDidOpenTextDocument` events. Language changes also trigger this event. */
        const textDocumentDidOpenListener = (document: vscode.TextDocument) => {
            if (vscode.languages.match(lang.SELECTOR, document) && document.uri.scheme !== 'git') {
                this.parseDocument(document, true);
            }
        };

        /** Handle `onDidSaveTextDocument` events. */
        const textDocumentDidSaveListener = (document: vscode.TextDocument) => {
            if (vscode.languages.match(lang.SELECTOR, document) && document.uri.scheme !== 'git') {
                this.parseDocument(document, true);
            }
        };

        /** Handle `onDidCloseTextDocument` events. Language changes also trigger this event. */
        const textDocumentDidCloseListener = (document: vscode.TextDocument) => {
            if (vscode.languages.match(lang.SELECTOR, document)) {
                const uriString = document.uri.toString();
                this.parseResults.delete(uriString);
                this.diagnosticCollection.delete(document.uri);

                // const config = vscode.workspace.getConfiguration('spec-command.workspace', document);
                // const diagnoseWorkspace = config.get<boolean>('diagnoseProblems', false);
                // if (!diagnoseWorkspace || !this.workspaceController?.allParseResults.has(uriString)) {
                //     this.diagnosticCollection.delete(document.uri);
                // }
            }
        };

        // const activeTextEditorDidChangeListener = (editor: vscode.TextEditor | undefined) => { };

        // Register providers and event handlers.
        context.subscriptions.push(
            // Register command handlers.
            vscode.commands.registerCommand('spec-command.inspectSyntaxTree', inspectSyntaxTreeCallback),

            // Register event listeners.
            vscode.workspace.onDidChangeTextDocument(textDocumentDidChangeListener),
            vscode.workspace.onDidOpenTextDocument(textDocumentDidOpenListener),
            vscode.workspace.onDidSaveTextDocument(textDocumentDidSaveListener),
            vscode.workspace.onDidCloseTextDocument(textDocumentDidCloseListener),
            // vscode.window.onDidChangeActiveTextEditor(activeTextEditorDidChangeListener),

            // Register providers.
            vscode.languages.registerDefinitionProvider(lang.SELECTOR, this),
            vscode.languages.registerReferenceProvider(lang.SELECTOR, this),
            vscode.languages.registerDocumentSymbolProvider(lang.SELECTOR, this),
            vscode.languages.registerDocumentDropEditProvider(lang.SELECTOR, this),
            vscode.workspace.registerTextDocumentContentProvider('spec-command', this),

            // Register other disposable objects to be disposed when the extension is deactivated.
            this,
            this.diagnosticCollection,
        );

        // Parse all open documents here since the `onDidOpenTextDocument`
        // event is not fired when the extension is activated by opening a file
        // the extension supports.
        // Since `parseDocument()` refers to the workspaceController, which is
        // set after the constructor is called, we need to wait for the next
        // tick of the event loop.
        Promise.resolve().then(() => {
            for (const document of vscode.workspace.textDocuments) {
                if (vscode.languages.match(lang.SELECTOR, document) && document.uri.scheme !== 'git') {
                    this.parseDocument(document, false);
                }
            }
        });
    }

    /**
     * Subroutine that collects information for code navigation/editing.
     */
    private parseDocument(document: vscode.TextDocument, updateWorkspaceParseResults: boolean) {
        // First run a simple parse of the document to collect symbols and diagnostics 
        // that do not depend on other files.
        const uriString = document.uri.toString();
        const config = vscode.workspace.getConfiguration('spec-command.problems', document);
        const diagnosticRules = config.get('rules', lang.defaultDiagnosticRules);

        const fileData = analyzeDocumentContent(document.getText(), diagnosticRules, true);
        this.parseResults.set(uriString, fileData);

        // Update the workspaceController's parse results if it exists and
        // the document is included in the workspace.
        if (
            updateWorkspaceParseResults &&
            this.workspaceController?.parseResults.has(uriString)
        ) {
            this.workspaceController.parseResults.set(uriString, Promise.resolve(fileData));
        }

        // Then run analysis that uses symbols in other files, and update the diagnostics.

        // If the previous parsing session is still runnning, cancel it.
        const oldTokenSource = this.tokenSources.get(uriString);
        if (oldTokenSource !== undefined) {
            oldTokenSource.cancel();
            oldTokenSource.dispose();
            this.tokenSources.delete(uriString);
        }

        // Create a new cancellation token for this parsing session.
        const newTokenSource = new vscode.CancellationTokenSource();
        this.tokenSources.set(uriString, newTokenSource);

        // Obtain the merged reference books from the current document, other documents, and workspace files,
        // and then analyze the document content with the merged reference books.
        this.mergedRefBooksAsync(true, true, newTokenSource.token).then(refBookMap => {
            if (refBookMap === undefined || newTokenSource.token.isCancellationRequested) { return; }
            const diagnostics = analyzeDocumentContent2(fileData, diagnosticRules, [...refBookMap.values()]);
            this.diagnosticCollection.set(document.uri, diagnostics);
        }).catch(err => {
            if (!newTokenSource.token.isCancellationRequested) {
                console.error(err);
            }
        }).finally(() => {
            if (this.tokenSources.get(uriString) === newTokenSource) {
                this.tokenSources.delete(uriString);
            }
            newTokenSource.dispose();
        });
    }

    /**
     * Returns the filtered parse results for the specified document and position.
     * @param document The text document to filter.
     * @param position The position in the document to filter.
     * @returns A map of filtered parse results.
     */
    public override filteredParseResults(document?: vscode.TextDocument, position?: vscode.Position): ReadonlyMap<string, lang.FileParseData> {
        if (document !== undefined && position !== undefined) {
            // Update the database for local variables for the current cursor position.
            const fileData = this.parseResults.get(document.uri.toString());
            if (fileData?.tree !== undefined) {
                const localParseData = { refBook: traversePartially(fileData.tree, position) };
                this.parseResults.set(lang.ACTIVE_FILE_URI, localParseData);
            } else {
                this.parseResults.delete(lang.ACTIVE_FILE_URI);
            }
        }
        return this.parseResults;
    }

    /**
     * Asynchronously obtain a Map object containing merged reference books.
     * @param includeDictionaries Whether to include reference books from built-in and user-defined dictionaries.
     * @param includeWorkspaces Whether to include reference books from workspaces.
     * @param token The cancellation token.
     * @param document The text document.
     * @param position The position in the document.
     * @returns Thenable that resolves to a Map of reference books.
     */
    private async mergedRefBooksAsync(includeDictionaries: boolean, includeWorkspaces: boolean, token?: vscode.CancellationToken, document?: vscode.TextDocument, position?: vscode.Position): Promise<Map<string, lang.ReferenceBook> | undefined> {
        const refBookMap: Map<string, lang.ReferenceBook> = new Map();

        for (const [uriString, fileData] of this.filteredParseResults(document, position)) {
            refBookMap.set(uriString, fileData.refBook);
        }

        if (includeDictionaries && this.dictionaryController !== undefined) {
            for (const [uriString, dictResult] of this.dictionaryController.filteredParseResults(document, position)) {
                refBookMap.set(uriString, (await dictResult).refBook);
                if (token !== undefined && token.isCancellationRequested) { return undefined; }
            }
        }

        if (includeWorkspaces && this.workspaceController !== undefined) {
            await this.workspaceController?.coreParseReady;
            if (token !== undefined && token.isCancellationRequested) { return undefined; }

            for (const [uriString, fileResult] of this.workspaceController.filteredParseResults(document, position)) {
                refBookMap.set(uriString, (await fileResult)?.refBook ?? new Map());
                if (token !== undefined && token.isCancellationRequested) { return undefined; }
            }
        }
        return refBookMap;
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

    // Required implementation of vscode.DefinitionProvider.
    public async provideDefinition(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): Promise<vscode.Definition | vscode.DefinitionLink[] | undefined> {
        const range = document.getWordRangeAtPosition(position);
        if (range === undefined) { return undefined; }

        const selectorName = document.getText(range);
        if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(selectorName)) { return undefined; }

        const mergedRefBooks = await this.mergedRefBooksAsync(false, true, token, document, position);
        if (token.isCancellationRequested || mergedRefBooks === undefined) { return undefined; }

        // Seek the identifier.
        const locations: vscode.Location[] = [];
        for (const [uriString, refBook] of mergedRefBooks) {
            const refItem = refBook.get(selectorName);
            if (refItem?.location !== undefined) {
                const uri = (uriString === lang.ACTIVE_FILE_URI) ? document.uri : vscode.Uri.parse(uriString, true);
                locations.push(new vscode.Location(uri, lang.convertRange(refItem.location)));
            }
        }
        return locations;
    }

    // Required implementation of vscode.ReferenceProvider.
    public async provideReferences(document: vscode.TextDocument, position: vscode.Position, context: vscode.ReferenceContext, token: vscode.CancellationToken): Promise<vscode.Location[] | undefined> {
        const range = document.getWordRangeAtPosition(position);
        if (!range || token.isCancellationRequested) { return undefined; }

        const name = document.getText(range);
        const current = this.parseResults.get(document.uri.toString())?.references?.get(name);
        if (!current) { return undefined; }
        const target = current.find(item => item.range.contains(position));
        if (!target) { return undefined; }

        const locations: vscode.Location[] = [];
        const collect = (uri: vscode.Uri, occurrences: lang.Occurrence[]) => {
            for (const item of occurrences) {
                if (item.binding === target.binding && (context.includeDeclaration || !item.declaration)) {
                    locations.push(new vscode.Location(uri, item.range));
                }
            }
        };

        // A local binding cannot occur outside this document.
        if (target.binding !== undefined) {
            collect(document.uri, current);
            return locations;
        }

        await this.workspaceController?.coreParseReady;
        if (token.isCancellationRequested) { return undefined; }
        for (const [uriString, data] of this.parseResults) {
            const occurrences = data.references?.get(name);
            if (occurrences) { collect(vscode.Uri.parse(uriString, true), occurrences); }
        }
        // The workspace controller excludes files already handled by open editors.
        if (this.workspaceController) {
            for (const [uriString, result] of this.workspaceController.filteredParseResults()) {
                const occurrences = (await result)?.references?.get(name);
                if (token.isCancellationRequested) { return undefined; }
                if (occurrences) { collect(vscode.Uri.parse(uriString, true), occurrences); }
            }
        }
        return locations;
    }

    // Required implementation of `vscode.DocumentSymbolProvider`.
    public provideDocumentSymbols(document: vscode.TextDocument, _token: vscode.CancellationToken): vscode.SymbolInformation[] | vscode.DocumentSymbol[] | undefined {
        return this.parseResults.get(document.uri.toString())?.symbols;
    }

    // Required implementation of `vscode.DocumentDropEditProvider`.
    // This function is called when a file is dropped into the editor.
    // This function returns a path string surrrounded by `qdofile()` function.
    public provideDocumentDropEdits(document: vscode.TextDocument, _position: vscode.Position, dataTransfer: vscode.DataTransfer, token: vscode.CancellationToken): vscode.ProviderResult<vscode.DocumentDropEdit> {
        // The value for 'text/uri-list' key in `dataTransfer` is a string of file list separated by '\r\n'.
        const uriList = dataTransfer.get('text/uri-list');
        if (uriList && typeof uriList.value === 'string') {
            const workspaceFolder = vscode.workspace.getWorkspaceFolder(document.uri);

            return new vscode.DocumentDropEdit(uriList.value.split('\r\n').map(
                uriString => {
                    // Append prefix for relative path, if specified in the configuration.
                    const path = vscode.Uri.parse(uriString, true).path;
                    let path2: string;
                    if (workspaceFolder && ((path2 = vscode.workspace.asRelativePath(path, false)) !== path)) {
                        // path2 = vscode.workspace.getConfiguration('spec-command.terminal', workspaceFolder).get<string>('filePathPrefix', '') + path2;
                    } else {
                        path2 = path;
                    }
                    return `qdofile("${path2}")\n`;
                }
            ).join(''));
        }
    }

    // Required implementation of vscode.TextDocumentContentProvider.
    public provideTextDocumentContent(uri: vscode.Uri, token: vscode.CancellationToken): vscode.ProviderResult<string> {
        if (token.isCancellationRequested) { return; }

        // Responds to the `"spec-command.inspectSyntaxTree"` command and shows the syntax tree of the selected document in JSON format.
        if (AST_URI === uri.with({ query: '', fragment: '' }).toString()) {
            const docUri = vscode.Uri.parse(uri.query, true);
            const editor = vscode.window.visibleTextEditors.find(editor => editor.document.uri.toString() === docUri.toString());
            if (editor !== undefined) {
                try {
                    const tree = parse(editor.document.getText());
                    // const content = JSON.stringify(tree, null, 2);
                    return JSON.stringify(tree, (key, value) => { return key === 'loc' ? undefined : value; }, 2);
                } catch (error) {
                    if (error instanceof SyntaxError) {
                        vscode.window.showErrorMessage(vscode.l10n.t('Syntax error in parsing: {0}', error.message));
                    } else if (error instanceof Error) {
                        vscode.window.showErrorMessage(vscode.l10n.t('Error in parsing: {0}', error.message));
                    } else {
                        vscode.window.showErrorMessage(vscode.l10n.t('Unknown error in parsing: {0}', String(error)));
                    }
                }
            }
        }
    }

    /**
     * Required implementation of `vscode.Disposable`.
     * This method is called when the extension is deactivated.
     */    public dispose(): void {
        for (const tokenSource of this.tokenSources.values()) {
            tokenSource.cancel();
            tokenSource.dispose();
        }
        this.tokenSources.clear();
    }
}

export function analyzeDocumentContent(content: string, diagnosticRules: lang.DiagnosticRules | undefined, isInEditor: boolean): lang.FileParseData {
    let tree: tree.Program;
    let diagnostics: vscode.Diagnostic[] | undefined;
    try {
        tree = parse(content);
    } catch (error) {
        if (diagnosticRules) {
            if (error instanceof SyntaxError) {
                diagnostics = [new vscode.Diagnostic(lang.convertRange(error.location), error.message)];
                diagnostics[0].code = 'syntax-error';
            } else if (error instanceof Error) {
                diagnostics = [new vscode.Diagnostic(new vscode.Range(0, 0, 0, 0), vscode.l10n.t('Error in parsing: {0}', error.message))];
            } else {
                diagnostics = [new vscode.Diagnostic(new vscode.Range(0, 0, 0, 0), vscode.l10n.t('Unknown error in parsing: {0}', String(error)))];
            }
        }
        return { refBook: new Map(), diagnostics };
    }

    const [refBook, symbols, traverserDiagnostics] = traverseWholly(tree, diagnosticRules);
    const references = collectReferences(tree);

    if (diagnosticRules) {
        const parserDiagnostics = tree.problems.map(problem => new vscode.Diagnostic(lang.convertRange(problem.loc), problem.message, problem.severity));
        diagnostics = parserDiagnostics.concat(traverserDiagnostics);
    }

    if (isInEditor) {
        return { refBook, references, tree, symbols, diagnostics };
    } else {
        return { refBook, references, diagnostics };
    }
}

export function analyzeDocumentContent2(parseResult: lang.FileParseData, diagnosticRules: lang.DiagnosticRules | undefined, referenceBooks: readonly lang.ReferenceBook[]) {
    if (parseResult.tree && diagnosticRules) {
        const diagnostics = traverseForFurtherDiagnostics(parseResult.tree, referenceBooks).filter(diagnostic => {
            return diagnostic.code && typeof diagnostic.code === 'string' && diagnostic.code in diagnosticRules && diagnosticRules[diagnostic.code as keyof typeof diagnosticRules] === true;
        });
        parseResult.diagnostics = (parseResult.diagnostics ?? []).concat(diagnostics);
    }
    return parseResult.diagnostics;
}
