import * as vscode from 'vscode';
import * as lang from './language';
import { SemVer, satisfies } from 'semver';

const suppressMessagesConfig = {
    'completionItem.label.detail': false,
    'completionItem.label.description': false,
    'completionItem.documentation': false,
    'signatureHelp.signatures.documentation': false,
    'hover.contents': false
};

type SuppressMessagesConfig = Partial<typeof suppressMessagesConfig>;

const enum TruncationLevel {
    full = 0,
    paragraph,
    line
}

/**
 * Abstract controller class that manages database for code hinting.
 */
export abstract class Controller<T extends lang.ParseResult> implements
    vscode.CompletionItemProvider<lang.CompletionItem>,
    vscode.HoverProvider,
    vscode.SignatureHelpProvider {

    protected readonly _parseResults: Map<string, T> = new Map();
    protected specVersion: SemVer;

    /** Return all parse results. Subclasses should not override this method. */
    public get parseResults(): Map<string, T> {
        return this._parseResults;
    }

    constructor(context: vscode.ExtensionContext) {
        this.specVersion = new SemVer(vscode.workspace.getConfiguration('spec-command').get<string>('specVersion', '6.13.4'));

        /** Handle `onDidChangeConfiguration` events. */
        const configurationDidChangeListener = (event: vscode.ConfigurationChangeEvent) => {
            if (event.affectsConfiguration('spec-command.specVersion')) {
                this.specVersion = new SemVer(vscode.workspace.getConfiguration('spec-command').get<string>('specVersion', '6.13.4'));
            }
        };

        // Register event handlers and providers.
        context.subscriptions.push(
            vscode.workspace.onDidChangeConfiguration(configurationDidChangeListener),
            vscode.languages.registerCompletionItemProvider(lang.SELECTOR, this),
            vscode.languages.registerHoverProvider(lang.SELECTOR, this),
            vscode.languages.registerSignatureHelpProvider(lang.SELECTOR, this, '(', ')', ','),
        );
    }

    // Required implementation of vscode.CompletionItemProvider.
    public async provideCompletionItems(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken, context: vscode.CompletionContext): Promise<vscode.CompletionList<lang.CompletionItem> | lang.CompletionItem[] | undefined> {
        const range = document.getWordRangeAtPosition(position);
        if (range === undefined) { return; }

        const selectorName = document.getText(range);
        if (!/^([a-zA-Z_][a-zA-Z0-9_]*|\$(\d+|\*|@|#|\$)?)$/.test(selectorName)) { return; }

        const config = vscode.workspace.getConfiguration('spec-command.suggest').get<SuppressMessagesConfig>('suppressMessages', suppressMessagesConfig);
        const suppressDetail = config['completionItem.label.detail'] ?? false;
        const suppressDescription = config['completionItem.label.description'] ?? false;
        const completionItems: lang.CompletionItem[] = [];

        for (const [uriString, result] of this.filteredParseResults(document, position)) {
            const refBook = (await result)?.refBook;
            if (token.isCancellationRequested) { return; }

            // Skip if the symbol is not found in a file.
            if (refBook === undefined) { continue; }

            const description = suppressDescription ?
                undefined :
                this.getCompletionItemLabelDescription(uriString);

            for (const [identifier, refItem] of refBook.entries()) {
                // Skip items if unavailable.
                if (refItem.available && !satisfies(this.specVersion, refItem.available.range)) {
                    continue;
                }

                // Create a completion item.
                const detail = (!suppressDetail && refItem.signature.startsWith(identifier)) ? refItem.signature.substring(identifier.length) : undefined;
                const label: vscode.CompletionItemLabel = { label: identifier, detail, description };
                const completionItem = new lang.CompletionItem(label, uriString, refItem.category);
                if (refItem.snippet) {
                    completionItem.insertText = new vscode.SnippetString(refItem.snippet);
                }

                // Add "Deprecated" tag if deprecated.
                if (refItem.deprecated && satisfies(this.specVersion, refItem.deprecated.range)) {
                    completionItem.tags = [vscode.CompletionItemTag.Deprecated];
                }

                // Add item to item list.
                completionItems.push(completionItem);
            }
        }
        return completionItems;
    }

    // Optional implementation of vscode.CompletionItemProvider.
    public async resolveCompletionItem(completionItem: lang.CompletionItem, token: vscode.CancellationToken): Promise<lang.CompletionItem | undefined> {
        const refUriString = completionItem.uriString;

        const config = vscode.workspace.getConfiguration('spec-command.suggest').get<SuppressMessagesConfig>('suppressMessages', suppressMessagesConfig);
        const truncationlevel = config['completionItem.documentation'] === true ? TruncationLevel.line : TruncationLevel.paragraph;

        // Find the symbol information about the symbol.
        const label = typeof completionItem.label === 'string' ? completionItem.label : completionItem.label.label;
        const refItem = (await this.parseResults.get(refUriString))?.refBook.get(label);
        if (token.isCancellationRequested) { return; }

        // Quit if the symbol is not found in the file.
        if (refItem === undefined) { return; }

        // Set the description of the completion item.
        // If the main description exists, append it.
        const documentation = new vscode.MarkdownString(truncateString(truncationlevel, refItem));

        // If overloaded signature exists, append them.
        if (refItem.overloads) {
            for (const overload of refItem.overloads) {
                // documentation.appendMarkdown('---');
                documentation.appendCodeblock(overload.signature);
                const truncatedString = truncateString(truncationlevel, overload);
                if (truncatedString) {
                    documentation.appendMarkdown(truncatedString);
                }
            }
        }

        // Copy completion item and update its properties.
        const newCompletionItem = Object.assign({}, completionItem);
        // const activeEditor = vscode.window.activeTextEditor;
        // const isCurrentDocument = activeEditor ? activeEditor.document.uri.toString() === refUriString : false;
        newCompletionItem.detail = this.getSignatureDescription(refItem, refUriString);
        newCompletionItem.documentation = documentation;

        return newCompletionItem;
    }

    // Required implementation of vscode.HoverProvider.
    public async provideHover(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): Promise<vscode.Hover | undefined> {
        const range = document.getWordRangeAtPosition(position);
        if (range === undefined) { return; }

        const selectorName = document.getText(range);
        if (!/^([a-zA-Z_][a-zA-Z0-9_]*|\$(\d+|\*|@|#|\$))$/.test(selectorName)) { return; }

        const config = vscode.workspace.getConfiguration('spec-command.suggest').get<SuppressMessagesConfig>('suppressMessages', suppressMessagesConfig);
        const truncationLevel = config['hover.contents'] === true ? TruncationLevel.paragraph : TruncationLevel.full;

        // Start to seek if the selection is a proper identifier.
        const contents: vscode.MarkdownString[] = [];

        for (const [uriString, result] of this.filteredParseResults(document, position)) {
            const refItem = (await result)?.refBook.get(selectorName);
            if (token.isCancellationRequested) { return; }

            // Skip if symbol is not found in a file.
            if (refItem === undefined) { continue; }

            // Create markdown text if symbol is found.
            // const isCurrentDocument = document.uri.toString() === uriString;
            let mainMarkdown = new vscode.MarkdownString().appendCodeblock(this.getSignatureDescription(refItem, uriString));

            const truncatedString = truncateString(truncationLevel, refItem);
            if (truncatedString) {
                mainMarkdown = mainMarkdown.appendMarkdown(truncatedString);
            }
            contents.push(mainMarkdown);

            // For overloaded functions, prepare additional markdown blocks.
            if (refItem.overloads) {
                for (const overload of refItem.overloads) {
                    let overloadMarkdown = new vscode.MarkdownString().appendCodeblock(overload.signature);
                    const truncatedString2 = truncateString(truncationLevel, overload);
                    if (truncatedString2) {
                        overloadMarkdown = overloadMarkdown.appendMarkdown(truncatedString2);
                    }
                    contents.push(overloadMarkdown);
                }
            }
        }
        return contents.length > 0 ? new vscode.Hover(contents) : undefined;
    }

    // Required implementation of vscode.SignatureHelpProvider.
    public async provideSignatureHelp(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken, context: vscode.SignatureHelpContext): Promise<vscode.SignatureHelp | undefined> {
        const signatureHint = parseSignatureInEditing(document.lineAt(position.line).text, position.character);
        if (signatureHint === undefined) { return; }

        const config = vscode.workspace.getConfiguration('spec-command.suggest').get<SuppressMessagesConfig>('suppressMessages', suppressMessagesConfig);
        const truncationLevel = config['signatureHelp.signatures.documentation'] === true ? TruncationLevel.paragraph : TruncationLevel.full;

        for (const [_, result] of this.filteredParseResults(document, position)) {
            const refItem = (await result)?.refBook.get(signatureHint.signature);
            if (token.isCancellationRequested) { return; }

            // Skip if symbol is not found in a file or symbol is not the one for a function.
            if (refItem === undefined || refItem.category !== 'function') { continue; }

            const signatureHelp = new vscode.SignatureHelp();
            const overloads = refItem.overloads ?? [{ signature: refItem.signature, description: refItem.description }];

            for (const overload of overloads) {
                // Assume that usage.signature must exist.
                const signatureInformation = new vscode.SignatureInformation(overload.signature);
                const truncatedString = truncateString(truncationLevel, overload);
                if (truncatedString) {
                    signatureInformation.documentation = new vscode.MarkdownString(truncatedString);
                }
                const parameters = getParameterInformation(overload.signature);
                if (parameters) {
                    signatureInformation.parameters = parameters;
                }
                signatureHelp.signatures.push(signatureInformation);
            }

            signatureHelp.activeParameter = signatureHint.argumentIndex;

            if (context.activeSignatureHelp && context.activeSignatureHelp.signatures[0].label === signatureHelp.signatures[0].label) {
                signatureHelp.activeSignature = context.activeSignatureHelp.activeSignature;
            } else {
                signatureHelp.activeSignature = 0;
            }

            if (signatureHelp.activeSignature >= signatureHelp.signatures.length) {
                signatureHelp.activeSignature = signatureHelp.signatures.length;
            }
            return signatureHelp;
        }
    }

    /**
     * Get parse results that are relevant to the current context.
     * Subclasses must implement this method.
     */
    public abstract filteredParseResults(document?: vscode.TextDocument, position?: vscode.Position): ReadonlyMap<string, T>;

    /**
     * Get description to be shown at the right side of a completion item.
     * Typical return value is the relative path of the file where the symbol is defined.
     */
    protected abstract getCompletionItemLabelDescription(uriString: string): string | undefined;

    /**
     * Get text to be shown aside the signature on the hover and resolved completion item.
     * Typical return value is short text about the type (category) of the symbol and some other information.
     */
    protected abstract getSignatureComment(categoryLabel: string, uriString: string): string;

    /**
     * Get the description about to be shown on the hover and in the resolved completion item.
     * The default implementation returns the symbol signature and the file where the symbol is defined.
     */
    private getSignatureDescription(item: lang.ReferenceItem, itemUriString: string): string {
        const symbolLabel = this.getSignatureComment(lang.getLabelForCategory(item.category), itemUriString);

        let mainText = `${item.signature} # ${symbolLabel}`;
        if (item.overloads && item.overloads.length > 1) {
            mainText += `, ${item.overloads.length} overloads`;
        }
        return mainText;
    }
}

function truncateString(level: TruncationLevel, item: { description?: string, deprecated?: lang.VersionRange, available?: lang.VersionRange }): string | undefined {
    let truncatedString: string | undefined;
    if (item.description) {
        if (level === TruncationLevel.full) {
            truncatedString = item.description;
        } else if (level === TruncationLevel.paragraph) {
            const endIndex = item.description.indexOf('\n\n');
            truncatedString = (endIndex >= 0) ? item.description.substring(0, endIndex) + '\n\n...' : item.description;
        } else if (level === TruncationLevel.line) {
            const endIndex = item.description.search(/\.\s|\n\n/);
            truncatedString = (endIndex >= 0) ? item.description.substring(0, endIndex) + '. ...' : item.description;
        }
    }

    if (level !== TruncationLevel.line) {
        if (item.available) {
            const tmpStr = lang.getVersionRangeDescription(item.available, 'available');
            truncatedString = truncatedString ? truncatedString + '\n\n' + tmpStr : tmpStr;
        }

        if (item.deprecated) {
            const tmpStr = lang.getVersionRangeDescription(item.deprecated, 'deprecated');
            truncatedString = truncatedString ? truncatedString + '\n\n' + tmpStr : tmpStr;
        }
    }
    return truncatedString;
}

function getParameterInformation(signature: string): vscode.ParameterInformation[] | undefined {
    const parenStart = signature.indexOf('(');
    const parenEnd = signature.lastIndexOf(')');
    if (parenStart < 0 || parenEnd < 0) {
        return undefined;
    }
    // const selectorName = signature.substring(0, parStart).trim();
    const parameters = signature.substring(parenStart + 1, parenEnd).trim().replace(/[[\]]/g, '').split(/\s*,\s*/);
    return parameters.map(parameter => new vscode.ParameterInformation(parameter));
}

function parseSignatureInEditing(line: string, position: number) {
    let substr = line.substring(0, position);

    // flatten paired parentheses:
    // from "parentfunc(sonfunc(a, b, c), daughterFunc(d, e"
    // to   "parentfunc(sonfunc_________, daughterFunc(d, e"
    for (; ;) {
        const newstr = substr.replace(/\([^()]*\)/g, substr => '_'.repeat(substr.length));
        if (newstr === substr) {
            substr = newstr;
            break;
        }
        substr = newstr;
    }

    // find an incomplete function call.
    // If the function calls are nested, get the last (i.e., the most nested) one.
    // currently I can not do in one-line regular expression.
    const regExp = /^(.*?)([a-zA-Z_][a-zA-Z0-9_]*)\(/;
    let prevMatch: RegExpMatchArray | null = null;
    let currMatch: RegExpMatchArray | null;
    while ((currMatch = substr.match(regExp)) !== null) {
        substr = substr.substring(currMatch[0].length);
        prevMatch = currMatch;
    }

    return prevMatch ? { 'signature': prevMatch[2], 'argumentIndex': substr.split(',').length - 1 } : undefined;
}
