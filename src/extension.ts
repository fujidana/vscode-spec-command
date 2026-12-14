import * as vscode from 'vscode';
import { DictionaryController } from './dictionary-controller';
import { DocumentController } from './document-controller';
import { WorkspaceController } from './workspace-controller';

// this method is called when your extension is activated
export function activate(context: vscode.ExtensionContext): void {
    const dictionaryController = new DictionaryController(context);
    const documentController = new DocumentController(context);
    const workspaceController = new WorkspaceController(context);

    dictionaryController.documentController = documentController;
    dictionaryController.workspaceController = workspaceController;

    documentController.dictionaryController = dictionaryController;
    documentController.workspaceController = workspaceController;

    workspaceController.dictionaryController = dictionaryController;
    workspaceController.documentController = documentController;
}

// this method is called when your extension is deactivated
export function deactivate(): void {
    return;
}
