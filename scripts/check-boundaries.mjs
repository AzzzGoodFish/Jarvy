import { readdirSync, readFileSync } from 'node:fs';
import { resolve, dirname, relative } from 'node:path';
import ts from 'typescript';

const root = resolve('src/server');
// The HTTP contract (A63): what the server and the web exchange, written once. Both may import it; it imports nothing outside itself.
const contract = resolve('src/contract');
// Shared pure-Node primitives (A115): daemon lifecycle and libvirt helpers used by both server and standalone jarvy-node.
const common = resolve('src/common');
// Standalone jarvy-node & desktop connector runtime (A96, A115): zero server imports; only `ws` as an external npm dependency.
const connect = resolve('src/connect');
const inside = (dir, path) => !relative(dir, path).startsWith('..');
function files(dir, pattern = /\.ts$/) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(item => item.isDirectory() ? files(resolve(dir, item.name), pattern) : pattern.test(item.name) ? [resolve(dir, item.name)] : []);
}
const failures = [];
// A package the server imports is one it declares (dependencies, or devDependencies for type-only imports): one only
// reached through another package's dependencies may not be installed where Jarvy can find it.
const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
const declared = new Set(Object.keys(manifest.dependencies ?? {})), typesOnly = new Set(Object.keys(manifest.devDependencies ?? {}));
const packageOf = specifier => specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0];
// Execution in work environments (A50): pi-env and the Pi Durable pieces it is built on stay in infra/env.
const EXECUTION = /^@earendil-works\/(pi-env|pi-durable|chord)(\/|$)/;
// No source file over 500 lines (AGENTS.md), server, common, contract and web alike.
for (const file of [...files(root), ...files(common), ...files(contract), ...files(resolve('src/web'), /\.(tsx?|css)$/)]) {
  if (readFileSync(file, 'utf8').split('\n').length > 501) failures.push(`${relative(resolve('src'), file)}: exceeds 500 lines`);
}
for (const file of files(root)) {
  const text = readFileSync(file, 'utf8');
  const layer = relative(root, file).split('/')[0];
  const syntax = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  for (const node of syntax.statements) {
    if ((!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) || !node.moduleSpecifier || !ts.isStringLiteral(node.moduleSpecifier)) continue;
    const specifier = node.moduleSpecifier.text;
    const resolved = specifier.startsWith('.') ? resolve(dirname(file), specifier) : null;
    if (resolved && inside(connect, resolved)) {
      failures.push(`${relative(resolve('src'), file)} → ${specifier} (src/server must not import src/connect; share pure-Node helpers via src/common)`);
      continue;
    }
    // The contract and common primitives count as no server layer.
    const target = resolved && !inside(contract, resolved) && !inside(common, resolved) ? relative(root, resolved).split('/')[0] : null;
    const forbidden = layer === 'api' && target === 'infra'
      || layer === 'service' && target === 'api'
      || layer === 'infra' && ['api', 'service', 'application.js'].includes(target)
      || layer === 'shared' && target !== null && target !== 'shared'
      || EXECUTION.test(specifier) && !relative(root, file).startsWith('infra/env/')
      || specifier.startsWith('@earendil-works/') && !EXECUTION.test(specifier) && !relative(root, file).startsWith('infra/pi/')
      || specifier === 'node:sqlite' && !relative(root, file).startsWith('infra/storage/')
      || specifier === 'sharp' && !relative(root, file).startsWith('infra/files/');
    if (forbidden) failures.push(`${relative(root, file)} → ${specifier}`);
    const bare = !specifier.startsWith('.') && !specifier.startsWith('node:') ? packageOf(specifier) : null;
    const typeOnly = ts.isImportDeclaration(node) && node.importClause?.isTypeOnly;
    if (bare && !declared.has(bare) && !(typeOnly && typesOnly.has(bare))) failures.push(`${relative(root, file)} → ${specifier} (not in package.json dependencies)`);
  }
}
// Shared pure-Node primitives: only node:*, src/common, and src/contract.
for (const file of files(common)) {
  const syntax = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  for (const node of syntax.statements) {
    if ((!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) || !node.moduleSpecifier || !ts.isStringLiteral(node.moduleSpecifier)) continue;
    const specifier = node.moduleSpecifier.text;
    if (specifier.startsWith('node:')) continue;
    const resolved = specifier.startsWith('.') ? resolve(dirname(file), specifier) : null;
    if (!resolved || (!inside(common, resolved) && !inside(contract, resolved))) {
      failures.push(`${relative(resolve('src'), file)} → ${specifier} (src/common imports only node:*, src/common, and src/contract)`);
    }
  }
}
// Standalone jarvy-node & desktop connector: only node:*, ws, src/connect, src/common, and src/contract (never src/server).
for (const file of files(connect)) {
  const syntax = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  for (const node of syntax.statements) {
    if ((!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) || !node.moduleSpecifier || !ts.isStringLiteral(node.moduleSpecifier)) continue;
    const specifier = node.moduleSpecifier.text;
    if (specifier.startsWith('node:') || specifier === 'ws') continue;
    const resolved = specifier.startsWith('.') ? resolve(dirname(file), specifier) : null;
    if (!resolved || (!inside(connect, resolved) && !inside(common, resolved) && !inside(contract, resolved))) {
      failures.push(`${relative(resolve('src'), file)} → ${specifier} (src/connect imports only node:*, ws, src/connect, src/common, and src/contract)`);
    }
  }
}
// The contract is plain types and pure functions: it imports only its own files, no package, Node or browser module.
for (const file of files(contract)) {
  const syntax = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  for (const node of syntax.statements) {
    if ((!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) || !node.moduleSpecifier || !ts.isStringLiteral(node.moduleSpecifier)) continue;
    const specifier = node.moduleSpecifier.text;
    if (!specifier.startsWith('.') || !inside(contract, resolve(dirname(file), specifier))) failures.push(`${relative(resolve('src'), file)} → ${specifier} (src/contract imports only itself)`);
  }
}
// The web is a client of the HTTP API: src/web imports only src/web and the contract, never src/server, statically, as a type or with import().
const web = resolve('src/web');
for (const file of files(web, /\.tsx?$/)) {
  const syntax = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const visit = node => {
    const specifier = (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) ? node.moduleSpecifier
      : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword ? node.arguments[0]
      : ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined;
    const target = specifier && ts.isStringLiteral(specifier) && specifier.text.startsWith('.') ? resolve(dirname(file), specifier.text) : null;
    // package.json: the version shown in About.
    if (target && !inside(web, target) && !inside(contract, target) && target !== resolve('package.json'))
      failures.push(`${relative(resolve('src'), file)} → ${specifier.text} (src/web imports only src/web and src/contract)`);
    ts.forEachChild(node, visit);
  };
  visit(syntax);
}
if (failures.length) { console.error(failures.join('\n')); process.exitCode = 1; }
else console.log('Architecture boundaries: OK');
