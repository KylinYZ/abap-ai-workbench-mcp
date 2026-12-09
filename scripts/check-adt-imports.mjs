import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import ts from 'typescript';

const sourceRoot = path.resolve('src');
const adtRoot = path.join(sourceRoot, 'adt');
const violations = [];
const publicEntries = new Set([
  'index',
  'AdtException',
  'AdtHTTP',
  'AmdpDiscoveryApi',
  'AnalyzeLintApi',
  'ApplicationLogApi',
  'BoundaryCheckApi',
  'CdsDependencyApi',
  'CloneObjectApi',
  'ClusterReadApi',
  'ContextCompressionApi',
  'CrossReferenceApi',
  'DescriptionApi',
  'ExecuteAbapApi',
  'GitBridgeApi',
  'HealthApi',
  'HelperRfcApi',
  'I18nReadApi',
  'ImpactAnalysisApi',
  'InstallDiagnosticsApi',
  'KnowledgeQueriesApi',
  'LoadDependencyGraph',
  'LoadGraphApi',
  'MessageClassApi',
  'MessageClassReadApi',
  'ReportJobApi',
  'ReportVariantsApi',
  'RevisionSourceApi',
  'SourceGrepApi',
  'SpoolJobApi',
  'TransactionReadApi',
  'TransportHistoryApi',
  'TransportLoadBoundaries',
  'TransportScope',
  'Ui5FilestoreApi',
  'UnitCoverageApi',
  'UsageExamplesApi',
  'WhereUsedConfigApi',
]);

async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await walk(fullPath));
    } else if (entry.isFile() && /\.[cm]?tsx?$/.test(entry.name)) {
      files.push(fullPath);
    }
  }

  return files;
}

function moduleSpecifier(node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isExternalModuleReference(node)) return node.expression;
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
  if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
    return node.arguments[0];
  }
}

for (const file of await walk(sourceRoot)) {
  const content = await readFile(file, 'utf8');
  const relativePath = path.relative(process.cwd(), file).replaceAll('\\', '/');
  const mayUseInternals = relativePath.startsWith('src/adt/') || relativePath.split('/').includes('__tests__');
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest);

  function visit(node) {
    const specifier = moduleSpecifier(node);
    if (specifier && ts.isStringLiteralLike(specifier)) {
      const target = specifier.text;
      const line = source.getLineAndCharacterOfPosition(specifier.getStart(source)).line + 1;
      if (target === 'abap-adt-api' || target.startsWith('abap-adt-api/')) {
        violations.push(`${relativePath}:${line}: imports the removed abap-adt-api package (${target})`);
      } else if (!mayUseInternals && /^\.\.?[/\\]/.test(target)) {
        const relativeTarget = path.relative(adtRoot, path.resolve(path.dirname(file), target));
        const insideAdt = !path.isAbsolute(relativeTarget) && relativeTarget !== '..' &&
          !relativeTarget.startsWith(`..${path.sep}`);
        const entry = relativeTarget.replace(/\.[cm]?[jt]sx?$/, '') || 'index';
        if (insideAdt && !publicEntries.has(entry)) {
          violations.push(`${relativePath}:${line}: imports an embedded ADT implementation module directly (${target})`);
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(source);
}

if (violations.length > 0) {
  console.error('ADT import audit failed:');
  for (const violation of violations) {
    console.error(`- ${violation}`);
  }
  process.exitCode = 1;
} else {
  console.log('ADT import audit passed.');
}
