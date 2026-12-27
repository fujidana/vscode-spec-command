import * as assert from 'assert';
import * as vscode from 'vscode';

async function tokensFor(content: string) {
    const document = await vscode.workspace.openTextDocument({ language: 'spec-command', content });
    const legend = await vscode.commands.executeCommand<vscode.SemanticTokensLegend>(
        'vscode.provideDocumentSemanticTokensLegend', document.uri);
    const tokens = await vscode.commands.executeCommand<vscode.SemanticTokens>(
        'vscode.provideDocumentSemanticTokens', document.uri);
    assert.ok(legend && tokens, 'Expected semantic tokens for a spec command file');

    const result: string[] = [];
    let line = 0;
    let column = 0;
    for (let i = 0; i < tokens.data.length; i += 5) {
        const [deltaLine, deltaColumn, length, type, flags] = tokens.data.subarray(i, i + 5);
        line += deltaLine;
        column = (deltaLine ? 0 : column) + deltaColumn;
        const text = document.lineAt(line).text.slice(column, column + length);
        const modifiers = legend.tokenModifiers.filter((_, index) => flags & (1 << index));
        result.push([text, legend.tokenTypes[type], ...modifiers].join(':'));
    }
    return result;
}

suite('Semantic highlighting', () => {
    suiteSetup(async () => {
        await vscode.extensions.getExtension('fujidana.spec-command')?.activate();
    });

    test('distinguishes function calls, parameters and macro expansion', async () => {
        const tokens = await tokensFor([
            'constant STEP 2',
            "def scale(n) '{ return(n * STEP) }'",
            "def move 'scale($1)'",
            'move 1',
        ].join('\n'));
        assert.deepStrictEqual(tokens, [
            'STEP:variable:declaration:readonly',
            'scale:function:declaration', 'n:parameter:declaration', 'n:parameter', 'STEP:variable:readonly',
            'move:macro:declaration', 'scale:function', '$1:parameter', 'move:macro',
        ]);
    });

    test('respects block scope and ignores strings and comments', async () => {
        const tokens = await tokensFor([
            'constant LIMIT 10',
            '{',
            '    local LIMIT',
            '    LIMIT = 3',
            '}',
            'global result',
            'result = "🧪 LIMIT" + LIMIT # LIMIT',
        ].join('\r\n'));
        assert.deepStrictEqual(tokens, [
            'LIMIT:variable:declaration:readonly', 'LIMIT:variable:declaration', 'LIMIT:variable',
            'result:variable:declaration', 'result:variable', 'LIMIT:variable:readonly',
        ]);
    });

    test('resolves a size from another document and a function from the dictionary', async () => {
        await vscode.workspace.openTextDocument({ language: 'spec-command', content: 'constant SAMPLE_COUNT 10\n' });
        const tokens = await tokensFor('array samples[SAMPLE_COUNT]\nsamples[0] = sqrt(4)\n');
        assert.deepStrictEqual(tokens, [
            'samples:variable:declaration', 'SAMPLE_COUNT:variable:readonly',
            'samples:variable', 'sqrt:function',
        ]);
    });
});
