import * as vscode from 'vscode';
import * as lang from './language';
import { Controller } from './controller';
import { SyntaxError, parse } from './parser';
import { traversePartially, traverseWholly, traverseForFurtherDiagnostics } from './traverser';
import { WorkspaceController } from './workspace-controller';
import type * as tree from './tree';

const AST_URI = 'spec-command://file/ast.json';

/**
 * A controller subclass that handles open documents.
 */
export class DocumentController extends Controller<lang.FileParseData> implements
    vscode.DefinitionProvider,
    vscode.DocumentSymbolProvider,
    vscode.DocumentDropEditProvider,
    vscode.TextDocumentContentProvider {

    private readonly diagnosticCollection = vscode.languages.createDiagnosticCollection('spec-commands');
    private parseSession: { tokenSource: vscode.CancellationTokenSource, documents: vscode.TextDocument[] } | undefined;

    public dictionaryController: Controller<lang.ParseResult> | undefined;
    public workspaceController: WorkspaceController | undefined;

    constructor(context: vscode.ExtensionContext) {
        super(context);

        /** Handle `spec-command.inspectSyntaxTree` command. */
        const inspectSyntaxTreeCallback = () => {
            const editor = vscode.window.activeTextEditor;
            if (editor && vscode.languages.match(lang.SELECTOR, editor.document)) {
                const uri = vscode.Uri.parse(AST_URI).with({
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
                this.parseDocuments([document], true);
            }
        };

        /** Handle `onDidOpenTextDocument` events. Language changes also trigger this event. */
        const textDocumentDidOpenListener = (document: vscode.TextDocument) => {
            if (vscode.languages.match(lang.SELECTOR, document) && document.uri.scheme !== 'git') {
                this.parseDocuments([document], true);
            }
        };

        /** Handle `onDidSaveTextDocument` events. */
        const textDocumentDidSaveListener = (document: vscode.TextDocument) => {
            if (vscode.languages.match(lang.SELECTOR, document) && document.uri.scheme !== 'git') {
                this.parseDocuments([document], true);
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
            vscode.languages.registerDocumentSymbolProvider(lang.SELECTOR, this),
            vscode.languages.registerDocumentDropEditProvider(lang.SELECTOR, this),
            vscode.workspace.registerTextDocumentContentProvider('spec-command', this),

            // Register diagnostic collection.
            this.diagnosticCollection,
        );

        // Parse all open documents here since the `onDidOpenTextDocument`
        // event is not fired when the extension is activated by opening a file
        // the extension supports.
        // Since `parseDocument()` refers to the workspaceController, which is
        // set after the constructor is called, we need to wait for the next
        // tick of the event loop.
        Promise.resolve().then(() => {
            const documents = vscode.workspace.textDocuments.filter(
                document => vscode.languages.match(lang.SELECTOR, document) && document.uri.scheme !== 'git'
            );
            this.parseDocuments(documents, false);
        });
    }

    /**
     * Subroutine that collects information for code navigation/editing.
     */
    private async parseDocuments(documents: vscode.TextDocument[], updateWorkspaceParseResults: boolean) {
        // First run a simple parse of the documents to collect symbols and 
        // diagnostics that do not depend on other files.
        const parseDataSet = documents.map(document => {
            const uriString = document.uri.toString();
            const config = vscode.workspace.getConfiguration('spec-command.problems', document);
            const diagnosticRules = config.get('rules', lang.defaultDiagnosticRules);

            const parseData = analyzeDocumentContent(document.getText(), diagnosticRules, true);
            this.parseResults.set(uriString, parseData);

            // Update the workspaceController's parse results if it exists and
            // the document is included in the workspace.
            if (
                updateWorkspaceParseResults &&
                this.workspaceController?.parseResults.has(uriString)
            ) {
                this.workspaceController.parseResults.set(uriString, Promise.resolve(parseData));
            }

            return { document, parseData, diagnosticRules };
        });

        if (this.workspaceController === undefined) { return; }

        // If the previous parsing session is still runnning and the target
        // documents are the same as the current ones, cancel it.
        if (
            this.parseSession !== undefined &&
            this.parseSession.documents.length === parseDataSet.length &&
            this.parseSession.documents.every((doc, index) => doc === parseDataSet[index].document)
        ) {
            this.parseSession.tokenSource.cancel();
        }
        const tokenSource = new vscode.CancellationTokenSource();
        this.parseSession = { tokenSource, documents };

        // Wait for the workspaceController to finish parsing all files in the workspace.
        const referenceBooks = await this.mergedReferenceBooks(tokenSource.token).finally(() => {
            tokenSource.dispose();
            if (this.parseSession?.tokenSource === tokenSource) {
                this.parseSession = undefined;
            }
        });
        if (referenceBooks === undefined || tokenSource.token.isCancellationRequested) { return; }

        // Then run analysis that uses symbols in other files, and update the diagnostics.
        for (const { document, parseData, diagnosticRules } of parseDataSet) {
            // Run analysis that uses symbols in other files.
            const diagnostics = analyzeDocumentContent2(parseData, diagnosticRules, referenceBooks);
            this.diagnosticCollection.set(document.uri, diagnostics);
        }
    }

    /**
     * Asynchronously update position-sensitive local symbol database.
     * @param document Text Document
     * @param position Position
     * @returns Thenable that resolves to a session container that contains parsed data.
     */
    private runLocalParseSession(document: vscode.TextDocument, position: vscode.Position) {
        // Update the database for local variables for the current cursor position.
        const parseResult = this.filteredParseResults.get(document.uri.toString());
        if (parseResult?.tree !== undefined) {
            const localParseData = { refBook: traversePartially(parseResult.tree, position) };
            this.parseResults.set(lang.ACTIVE_FILE_URI, localParseData);
            return localParseData;
        } else {
            this.parseResults.delete(lang.ACTIVE_FILE_URI);
            return undefined;
        }
    }

    /**
     * Asynchronously obtain an array of reference books of both built-in
     * symbols and those defined in files.     
     * @returns Thenable that resolves to an array of reference books.
     */
    private async mergedReferenceBooks(token: vscode.CancellationToken) {
        await this.workspaceController?.coreParseReady;
        if (token.isCancellationRequested) { return undefined; }

        const refBooks: lang.ReferenceBook[] = [];
        // dictionaryParseSessionMap is set after the constructor is called, so it is safe to use the non-null assertion operator.
        const promises = [
            ...this.filteredParseResults.values(),
            ...(this.dictionaryController?.filteredParseResults.values() ?? []),
            ...(this.workspaceController?.filteredParseResults.values() ?? []),
        ];

        const settledResults = await Promise.allSettled(promises);
        if (token.isCancellationRequested) { return undefined; }

        for (const settledResult of settledResults) {
            if (settledResult.status === 'fulfilled' && settledResult.value) {
                refBooks.push(settledResult.value.refBook);
            }
        }
        return refBooks;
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

    // Required implementation of vscode.CompletionItemProvider, overriding the super class.
    public override async provideCompletionItems(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken, context: vscode.CompletionContext): Promise<vscode.CompletionList<lang.CompletionItem> | lang.CompletionItem[] | undefined> {
        if (token.isCancellationRequested) { return; }

        // Update the database for local variables for the current cursor position.
        this.runLocalParseSession(document, position);

        return super.provideCompletionItems(document, position, token, context);
    }

    // Required implementation of vscode.HoverProvider, overriding the super class.
    public override async provideHover(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): Promise<vscode.Hover | undefined> {
        if (token.isCancellationRequested) { return; }

        // Update the database for local variables for the current cursor position.
        this.runLocalParseSession(document, position);

        return super.provideHover(document, position, token);
    }

    // Required implementation of vscode.DefinitionProvider.
    public async provideDefinition(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): Promise<vscode.Definition | vscode.DefinitionLink[] | undefined> {
        if (token.isCancellationRequested) { return; }

        const range = document.getWordRangeAtPosition(position);
        if (range === undefined) { return; }

        const selectorName = document.getText(range);
        if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(selectorName)) { return; }

        // Update the database for local variables for the current cursor position.
        this.runLocalParseSession(document, position);

        // Seek the identifier.
        const locations: vscode.Location[] = [];
        for (const [uriString, result] of this.filteredParseResults.entries()) {
            const uri = (uriString === lang.ACTIVE_FILE_URI) ? document.uri : vscode.Uri.parse(uriString);

            // Scan all types of symbols in the database of the respective files.
            const refItem = (await result)?.refBook.get(selectorName);
            if (token.isCancellationRequested) { return; }

            if (refItem && refItem.location) {
                locations.push(new vscode.Location(uri, lang.convertRange(refItem.location)));
            }
        }
        return locations;
    }

    // Required implementation of `vscode.DocumentSymbolProvider`.
    public async provideDocumentSymbols(document: vscode.TextDocument, token: vscode.CancellationToken): Promise<vscode.SymbolInformation[] | vscode.DocumentSymbol[] | undefined> {
        return (await this.filteredParseResults.get(document.uri.toString()))?.symbols;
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
                    const path = vscode.Uri.parse(uriString).path;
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
            const docUri = vscode.Uri.parse(uri.query);
            const editor = vscode.window.visibleTextEditors.find(editor => editor.document.uri.toString() === docUri.toString());
            if (editor) {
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

    if (diagnosticRules) {
        const parserDiagnostics = tree.problems.map(problem => new vscode.Diagnostic(lang.convertRange(problem.loc), problem.message, problem.severity));
        diagnostics = parserDiagnostics.concat(traverserDiagnostics);
    }

    if (isInEditor) {
        return { refBook, tree, symbols, diagnostics };
    } else {
        return { refBook, diagnostics };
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
