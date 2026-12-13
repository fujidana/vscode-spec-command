// The module 'vscode' contains the VS Code extensibility API
// Import the module and reference it with the alias vscode in your code below
import * as vscode from 'vscode';
import { DictionaryController } from './dictionary-controller';
import { DocumentController } from './document-controller';

// this method is called when your extension is activated
export function activate(context: vscode.ExtensionContext): void {
    const dictionaryController = new DictionaryController(context);
    const documentController = new DocumentController(context);

    dictionaryController.fileParseResults = documentController.parseResults;
    documentController.dictionaryParseResults = dictionaryController.parseResults;
}

// this method is called when your extension is deactivated
export function deactivate(): void {
    return;
}
