import * as vscode from 'vscode';
// import * as estraverse from 'estraverse';
import * as lang from './language';
import type * as tree from './tree';

const estraverse = require('estraverse');

/**
 * Visitor keys for spec language.
 */
const VISITOR_KEYS = {
    Program: ['body'],
    EmptyStatement: [],
    BlockStatement: ['body'],
    IfStatement: ['test', 'consequent', 'alternate'],
    WhileStatement: ['test', 'body'],
    ForStatement: ['init', 'test', 'update', 'body'],
    ForInStatement: ['left', 'right', 'body'],
    BreakStatement: [], // ['label'],
    ContinueStatement: [], // ['label'],
    ReturnStatement: ['argument'],
    FunctionDeclaration: ['id', 'params', 'body'],
    VariableDeclaration: ['declarations'],
    VariableDeclarator: ['id', 'init'],
    ExpressionStatement: ['expression'],
    SequenceExpression: ['expressions'],
    UnaryExpression: ['argument'],
    BinaryExpression: ['left', 'right'],
    AssignmentExpression: ['left', 'right'],
    UpdateExpression: ['argument'],
    LogicalExpression: ['left', 'right'],
    ConditionalExpression: ['test', 'consequent', 'alternate'],
    CallExpression: ['callee', 'arguments'],
    MemberExpression: ['object', 'properties'], // ['object', 'property'],
    ObjectExpression: ['properties'],
    Property: ['keys', 'value'], // ['key', 'value'],
    Identifier: ['params'], //[],
    Literal: [],
    ArrayPattern: ['elements'],

    // Node types specific to spec.
    MacroStatement: ['callee', 'arguments'],
    ExitStatement: [],
    QuitStatement: [],
    UnclassifiedStatement: [],
    IndirectPattern: ['expression'],
    MemberAccessProperty: ['values'],
    SliceElement: ['start', 'end'],
    MacroParameter: [],
    UnclassifiedExpression: [],
};

export function traverseWholly(program: tree.Program, diagnosticRules: lang.DiagnosticRules | undefined): [lang.ReferenceBook, vscode.DocumentSymbol[], vscode.Diagnostic[]] {
    // Create variables to store data.
    const refBook: lang.ReferenceBook = new Map();
    const symbols: vscode.DocumentSymbol[] = [];
    const diagnostics: vscode.Diagnostic[] = [];
    const blockStack: tree.BlockStatement[] = [];

    // Traverse the syntax tree.
    estraverse.traverse(program, {
        enter: (node: tree.Node, parent: tree.Node | null) => {
            // console.log('enter', node.type, parent?.type);
            if (parent === null && node.type === 'Program') {
                // If it is a top-level, dig in.
                return;
            } else if (node.type.endsWith('Statement') || node.type.endsWith('Declaration')) {
                if (!node.loc) {
                    console.log('Statement should have location. This may be a bug in the parser.');
                    return;
                }
                const nodeRange = lang.convertRange(node.loc);

                // Treat a line comment starting with `MARK|TODO|FIXME` as a symbol.
                if (node.leadingComments) {
                    for (const leadingComment of node.leadingComments) {
                        let matched: RegExpMatchArray | null;
                        if (leadingComment.type === 'Line' && leadingComment.loc && (matched = leadingComment.value.match(/^(\s*(MARK|TODO|FIXME):\s+)((?:(?!--).)+)(?:--\s*(.+))?$/)) !== null) {
                            const range1 = lang.convertRange(leadingComment.loc);
                            const range2 = range1.with(range1.start.translate(undefined, matched[1].length + 1));
                            const symbol = new vscode.DocumentSymbol(matched[3], matched[4] !== undefined ? matched[4] : '', vscode.SymbolKind.Key, range1, range2);
                            if (symbols.length !== 0 && symbols[symbols.length - 1].range.contains(range1)) {
                                symbols[symbols.length - 1].children.push(symbol);
                            } else {
                                symbols.push(symbol);
                            }
                        }
                    }
                }

                if (node.type === 'FunctionDeclaration') {
                    // Register a document symbol.
                    if (node.id && node.id.loc) {
                        const idName = node.id.name;
                        const idRange = lang.convertRange(node.id.loc);

                        let symbolKind: vscode.SymbolKind;
                        if (node.params) {
                            symbolKind = vscode.SymbolKind.Function;
                            // const params = currentNode.params.map(param => (param.type === 'Identifier') ? param.name : '') ;
                            // symbol = new vscode.DocumentSymbol(idName, '(' + params.join(' ,') + ')', vscode.SymbolKind.Function, stmtRange, idRange);
                        } else {
                            symbolKind = vscode.SymbolKind.Module;
                        }
                        const symbol = new vscode.DocumentSymbol(idName, '', symbolKind, nodeRange, idRange);

                        if (symbols.length !== 0 && symbols[symbols.length - 1].range.contains(nodeRange)) {
                            symbols[symbols.length - 1].children.push(symbol);
                        } else {
                            symbols.push(symbol);
                        }
                    }

                    // Register a top-level item as a reference item.
                    if (parent?.type === 'Program') {
                        if (node.params) {
                            // Register the id as a function if parameter is not null.
                            const signature = `${node.id.name}(${node.params.map(param => (param.type === 'Identifier') ? param.name : '').join(', ')})`;
                            refBook.set(node.id.name, makeReferenceItem(node, signature, 'function'));
                        } else {
                            // Register the id as a traditional macro if parameter is null.
                            refBook.set(node.id.name, makeReferenceItem(node, node.id.name, 'macro'));
                        }
                    }

                } else if (node.type === 'VariableDeclaration' && node.kind !== 'unglobal') {
                    // Register a document symbol.
                    for (const declarator of node.declarations) {
                        if (declarator.id.type === 'Identifier' && declarator.id.loc) {
                            const idName = declarator.id.name;
                            const idRange = lang.convertRange(declarator.id.loc);
                            const idDetail = '';
                            // const idDetail = (declarator.init && declarator.init.type === 'Literal' && declarator.init.raw) ? ' = ' + declarator.init.raw : '';
                            let symbolKind: vscode.SymbolKind;
                            if (node.dataarray) {
                                symbolKind = vscode.SymbolKind.Array;
                            } else if (node.kind === 'const') {
                                symbolKind = vscode.SymbolKind.Constant;
                            } else if (node.kind === 'local' || node.kind === 'global') {
                                symbolKind = vscode.SymbolKind.Variable;
                            } else {
                                symbolKind = vscode.SymbolKind.Null;
                            }
                            const symbol = new vscode.DocumentSymbol(idName, idDetail, symbolKind, idRange, idRange);
                            if (symbols.length !== 0 && symbols[symbols.length - 1].range.contains(nodeRange)) {
                                symbols[symbols.length - 1].children.push(symbol);
                            } else {
                                symbols.push(symbol);
                            }
                        }
                    }

                    // Register a top-level item as a reference item.
                    if (parent?.type === 'Program') {
                        for (const declarator of node.declarations) {
                            if (declarator.id.type === 'Identifier') {
                                const signature =
                                    declarator.init?.type === 'Literal' ?
                                        `${declarator.id.name} = ${declarator.init.raw}` :
                                        declarator.id.name;
                                if (node.dataarray) {
                                    refBook.set(declarator.id.name, makeReferenceItem(node, signature, 'array'));
                                } else if (node.kind === 'const') {
                                    refBook.set(declarator.id.name, makeReferenceItem(node, signature, 'constant'));
                                } else if (node.kind === 'local' || node.kind === 'global') {
                                    refBook.set(declarator.id.name, makeReferenceItem(node, signature, 'variable'));
                                } else {
                                    console.log(`Failed to categorize variable declaration for ${declarator.id.name}`);
                                }
                            }
                        }
                    }

                    // Diagnose problems.
                    if (diagnosticRules && diagnosticRules['no-local-outside-block']) {
                        if (node.kind === 'local' && blockStack.length === 0) {
                            const diagnostic = new vscode.Diagnostic(
                                nodeRange,
                                vscode.l10n.t('Local variable is declared outside a block.'),
                                vscode.DiagnosticSeverity.Warning
                            );
                            diagnostic.code = 'no-local-outside-block';
                            diagnostics.push(diagnostic);
                        }
                    }
                } else if (node.type === 'BlockStatement') {
                    // If it is a block statement, push it to the stack.
                    blockStack.push(node);
                }
            } else {
                // If not any type of statements, skip.
                return estraverse.VisitorOption.Skip;
            }
        },
        leave: (node: tree.Node, parent: tree.Node | null) => {
            // console.log('leave', node.type, parent?.type);
            if (node.type === 'BlockStatement') {
                const block = blockStack.pop();
                if (block !== node) {
                    console.log('Block stack mismatch. This may be a bug in the parser or the traverser.');
                }
            }
        },
        keys: VISITOR_KEYS,
    });

    return [refBook, symbols, diagnostics];
}

// Macro functions have implicit arguments, plus extra variables for macro hardware (see mac_hdw).
function implicitVariables(functionName: string): string[] {
    const names = Array.from({ length: 16 }, (_, index) => `arg${index}`);
    const hardware = functionName.match(/^([a-zA-Z_][a-zA-Z0-9_]*)_(config|cmd|par)$/);
    if (hardware) {
        names.push(`${hardware[1]}_ADDR`, `${hardware[1]}_CONPAR`);
    }
    return names;
}

/** Keep identifier ranges, not the entire syntax tree, for unopened files. */
export function collectReferences(program: tree.Program): Map<string, lang.Occurrence[]> {
    const references = new Map<string, lang.Occurrence[]>();
    const scopes: Map<string, symbol>[] = [];

    function record(id: tree.Identifier, declaration: boolean) {
        if (!id.loc || id.params) { return; } // e.g. motor$1 is only known at runtime.

        // Top-level symbols are shared by name. Inside a block, a declaration
        // shadows the outer binding from that point until the end of the block.
        const name = id.name;
        if (declaration && scopes.length) {
            scopes[0].set(name, Symbol(name));
        }
        const binding = scopes.find(scope => scope.has(name))?.get(name);
        const occurrences = references.get(name) ?? [];
        occurrences.push({ range: lang.convertRange(id.loc), declaration, binding });
        references.set(name, occurrences);
    }

    estraverse.traverse(program, {
        enter: (node: tree.Node, parent: tree.Node | null) => {
            if (node.type === 'FunctionDeclaration') {
                record(node.id, true);
                scopes.unshift(new Map());
                if (node.params) {
                    for (const name of ['argc', 'argv', ...implicitVariables(node.id.name)]) {
                        scopes[0].set(name, Symbol(name));
                    }
                    for (const param of node.params) {
                        record(param, true);
                    }
                }
            } else if (node.type === 'BlockStatement') {
                scopes.unshift(new Map());
            } else if (node.type === 'VariableDeclarator' && parent?.type === 'VariableDeclaration' && node.id.type === 'Identifier') {
                record(node.id, parent.kind !== 'unglobal');
            } else if (node.type === 'UnclassifiedExpression' && (node.raw === 'ifd' || node.raw === 'ifp')) {
                // The grammar handles these two standard macros as conditions.
                record({ type: 'Identifier', name: node.raw, loc: node.loc }, false);
            } else if (node.type === 'Identifier') {
                // Declaration identifiers were recorded above, but initializers are uses.
                if (parent?.type === 'FunctionDeclaration' || (parent?.type === 'VariableDeclarator' && parent.id === node)) {
                    return;
                }
                record(node, false);
            }
        },
        leave: (node: tree.Node) => {
            if (node.type === 'BlockStatement' || node.type === 'FunctionDeclaration') {
                scopes.shift();
            }
        },
        keys: {
            ...VISITOR_KEYS,
            VariableDeclarator: ['id', 'sizes', 'init'],
            // Peggy stores conditional branches under left/right, unlike ESTree.
            ConditionalExpression: ['test', 'left', 'right'],
        },
    });
    return references;
}

export function traversePartially(program: tree.Program, position: vscode.Position): lang.ReferenceBook {
    // Create variables to store data.
    const refBook: lang.ReferenceBook = new Map();

    // Traverse the syntax tree.
    estraverse.traverse(program, {
        enter: (node: tree.Node, parent: tree.Node | null) => {
            // console.log('enter', node.type, parent?.type);

            if (parent === null && node.type === 'Program') {
                // if it is a top-level, dig in.
                return;
            } else if (!node.type.endsWith('Statement') && !node.type.endsWith('Declaration')) {
                // if not any type of statements, skip.
                return estraverse.VisitorOption.Skip;
            } else if (!node.loc) {
                console.log('Statement should have location. This may be a bug in the parser.');
                return;
            }

            const nodeRange = lang.convertRange(node.loc);

            // in case of active document
            // if (nodeRange.contains(position)) {
            //     nestedNodes.push(node.type);
            // }

            if (node.type === 'BlockStatement' && nodeRange.end.isBefore(position)) {
                // Skip the code block that ends before the cursor.
                return estraverse.VisitorOption.Skip;

            } else if (node.type === 'FunctionDeclaration' && node.params && nodeRange.contains(position)) {
                // Register arguments of function as variables if the cursor is in the function block.
                for (const param of node.params) {
                    if (param.type === 'Identifier') {
                        const refItem: lang.ReferenceItem = { signature: param.name, category: 'variable', location: node.loc };
                        refBook.set(param.name, refItem);
                    }
                }
            } else if (nodeRange.start.isAfter(position)) {
                return estraverse.VisitorOption.Break;
            }

            if (parent?.type !== 'Program') {
                if (node.type === 'FunctionDeclaration' && node.id) {
                    if (node.params) {
                        // register the id as a function if parameter is not null.
                        const signature = `${node.id.name}(${node.params.map(param => (param.type === 'Identifier') ? param.name : '').join(', ')})`;
                        refBook.set(node.id.name, makeReferenceItem(node, signature, 'function'));
                    } else {
                        // register the id as a traditional macro if parameter is null.
                        refBook.set(node.id.name, makeReferenceItem(node, node.id.name, 'macro'));
                    }
                } else if (node.type === 'VariableDeclaration' && node.kind !== 'unglobal') {
                    for (const declarator of node.declarations) {
                        if (declarator.id.type === 'Identifier') {
                            const signature =
                                declarator.init?.type === 'Literal' ?
                                    `${declarator.id.name} = ${declarator.init.raw}` :
                                    declarator.id.name;
                            if (node.dataarray) {
                                refBook.set(declarator.id.name, makeReferenceItem(node, signature, 'array'));
                            } else if (node.kind === 'const') {
                                refBook.set(declarator.id.name, makeReferenceItem(node, signature, 'constant'));
                            } else if (node.kind === 'local' || node.kind === 'global') {
                                refBook.set(declarator.id.name, makeReferenceItem(node, signature, 'variable'));
                            } else {
                                console.log(`Failed to categorize variable declaration for ${declarator.id.name}`);
                            }
                        }
                    }
                }
            }
        },
        // leave: (node, parent) => {
        //     console.log('leave', node.type, parent?.type);
        // },
        keys: VISITOR_KEYS,
    });

    return refBook;
}

export function traverseForFurtherDiagnostics(program: tree.Program, referenceBooks: readonly lang.ReferenceBook[]) {
    const diagnostics: vscode.Diagnostic[] = [];
    const blockStack: tree.BlockStatement[] = [];
    // type RefBookKey = 'variable' | 'array' | 'constant';
    let refBook: lang.ReferenceBook = new Map();
    const refBookStack: typeof refBook[] = [refBook];

    // Traverse the syntax tree.
    estraverse.traverse(program, {
        enter: (node: tree.Node, parent: tree.Node | null) => {
            if (node.type === 'BlockStatement') {
                // If it is a block statement, push it to the stack.
                refBook = new Map();
                blockStack.push(node);
                refBookStack.unshift(refBook);
                if (parent?.type === 'FunctionDeclaration' && parent.params) {
                    // Register parameters of function.
                    parent.params.forEach(param => {
                        refBook.set(param.name, { signature: param.name, category: 'variable' });
                    });
                    for (const name of implicitVariables(parent.id.name)) {
                        refBook.set(name, { signature: name, category: 'variable' });
                    }
                }
            } else if (node.type === 'VariableDeclaration') {
                for (const declarator of node.declarations) {
                    if (declarator.id.type === 'Identifier') {
                        if (node.dataarray) {
                            refBook.set(declarator.id.name, { signature: declarator.id.name, category: 'array' });
                        } else if (node.kind === 'const') {
                            refBook.set(declarator.id.name, { signature: declarator.id.name, category: 'constant' });
                        } else if (node.kind === 'local' || node.kind === 'global') {
                            refBook.set(declarator.id.name, { signature: declarator.id.name, category: 'variable' });
                        }
                    }
                }
            } else if (node.type === 'Identifier') {
                if (parent?.type === 'FunctionDeclaration' || parent?.type === 'VariableDeclarator') {
                    // Skip if the identifier is used in a declaration.
                    return;
                } else if (node.params) {
                    // Skip if the identifier contains macro parameters such as `$1`.
                    return;
                }
                let flag = false;
                for (const refBook2 of refBookStack.concat(...referenceBooks)) {
                    if (refBook2.has(node.name)) {
                        flag = true;
                        break;
                    }
                }
                if (flag === false && node.loc) {
                    // If the identifier is not found in the reference book, it may be a problem.
                    if (parent?.type === 'MacroStatement' && parent.builtin !== true && parent.arguments.includes(node)) {
                        const diagnostic = new vscode.Diagnostic(
                            lang.convertRange(node.loc),
                            vscode.l10n.t('"{0}" as macro argument is not declared.', node.name),
                            vscode.DiagnosticSeverity.Information
                        );
                        diagnostic.code = 'no-undeclared-macro-argument';
                        diagnostics.push(diagnostic);
                    } else {
                        const diagnostic = new vscode.Diagnostic(
                            lang.convertRange(node.loc),
                            vscode.l10n.t('"{0}" is used without declaration.', node.name),
                            vscode.DiagnosticSeverity.Information
                        );
                        diagnostic.code = 'no-undeclared-variable';
                        diagnostics.push(diagnostic);
                    }
                }
            }
        },
        leave: (node: tree.Node, parent: tree.Node | null) => {
            // console.log('leave', node.type, parent?.type);
            if (node.type === 'BlockStatement') {
                const block = blockStack.pop();
                const refBookShifted = refBookStack.shift();
                if (block !== node || refBookShifted !== refBook) {
                    console.log('Block stack mismatch. This may be a bug in the parser or the traverser.');
                }
                refBook = refBookStack[0];
            }
        },
        keys: VISITOR_KEYS,
    });

    return diagnostics;
}

function makeReferenceItem(node: tree.Node, signature: string, category: lang.ReferenceCategory): lang.ReferenceItem {
    // Create a reference item from the node and signature string.
    let description: string | undefined;
    if (node.leadingComments && node.leadingComments.length > 0) {
        description = node.leadingComments[node.leadingComments.length - 1].value;
    }
    return { signature, category, description, location: node.loc };
}
