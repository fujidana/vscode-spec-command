import * as assert from 'assert';
import * as vscode from 'vscode';

suite('Go to References', () => {
    suiteSetup(async () => {
        await vscode.extensions.getExtension('fujidana.spec-command')!.activate();
    });

    let buffer: vscode.TextDocument;
    async function open(content: string) {
        buffer = await vscode.workspace.openTextDocument({ language: 'spec-command', content });
        return buffer;
    }

    teardown(async () => {
        if (buffer && !buffer.isClosed) {
            await vscode.window.showTextDocument(buffer);
            await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
        }
    });

    async function references(document: vscode.TextDocument, line: number, column: number) {
        const locations = await vscode.commands.executeCommand<vscode.Location[]>(
            'vscode.executeReferenceProvider', document.uri, new vscode.Position(line, column)
        );
        return locations.map(({ uri, range: { start, end } }) => {
            const file = uri.toString() === document.uri.toString() ? 'here' : vscode.workspace.asRelativePath(uri);
            return `${file}:${start.line}:${start.character}-${end.character}`;
        }).sort();
    }

    test('finds calls in unopened files without matching comments, strings or dynamic names', async () => {
        const document = await open([
            "def scan_point(x) '{ print x }'",
            'scan_point(1)',
            '# scan_point',
            'print "scan_point"',
            'print scan_point$1',
        ].join('\n'));

        const expected = ['caller.mac:0:0-10', 'here:0:4-14', 'here:1:0-10'];
        assert.deepStrictEqual(await references(document, 0, 6), expected);
        assert.deepStrictEqual(await references(document, 1, 2), expected);
        for (const line of [2, 3, 4]) {
            assert.deepStrictEqual(await references(document, line, 9), []);
        }
    });

    test('separates a parameter, a nested local and a global with the same name', async () => {
        const document = await open([
            'global count',
            "def demo(count) '{",
            '  print count',
            '  { local count; print count }',
            '  print count',
            "}'",
            'print count',
        ].join('\n'));

        assert.deepStrictEqual(await references(document, 2, 10), ['here:1:9-14', 'here:2:8-13', 'here:4:8-13']);
        assert.deepStrictEqual(await references(document, 3, 12), ['here:3:10-15', 'here:3:23-28']);
        assert.deepStrictEqual(await references(document, 6, 8), ['here:0:7-12', 'here:6:6-11']);
    });

    test('includes traditional macro calls and keeps implicit arguments local to each function', async () => {
        const document = await open([
            "def sample '{ print 1 }'",
            'sample',
            "def first() '{ sample; print arg1 }'",
            "def other() '{ sample; print arg1 }'",
        ].join('\n'));

        assert.deepStrictEqual(await references(document, 1, 3), ['here:0:4-10', 'here:1:0-6', 'here:2:15-21', 'here:3:15-21']);
        assert.deepStrictEqual(await references(document, 2, 30), ['here:2:29-33']);
    });

    test('recognizes standard macros parsed as conditions', async () => {
        const document = await open("def ifd 'print 1'\nifd print 1\ndef ifp 'print 1'\nifp print 1");
        assert.deepStrictEqual(await references(document, 1, 1), ['here:0:4-7', 'here:1:0-3']);
        assert.deepStrictEqual(await references(document, 3, 1), ['here:2:4-7', 'here:3:0-3']);
    });

    test('includes initializers, array dimensions, indices and both conditional branches', async () => {
        const document = await open([
            'global width',
            'constant limit width',
            'array values[width]',
            'values[width] = width',
            'print flag ? width : width',
            'unglobal width',
        ].join('\n'));

        assert.deepStrictEqual(await references(document, 2, 15), [
            'here:0:7-12', 'here:1:15-20', 'here:2:13-18', 'here:3:16-21', 'here:3:7-12',
            'here:4:13-18', 'here:4:21-26', 'here:5:9-14',
        ]);
    });
});
