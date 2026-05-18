import * as vscode from 'vscode';
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';

type Metric = {
  name?: string;
  filePath?: string;
  lineNumber: number;
  lcomScore: number;
  dependencies?: string[] | number;
};

type NativeRange = {
  start?: {
    line?: number;
    column?: number;
  };
  end?: {
    line?: number;
    column?: number;
  };
};

type NativeSymbol = {
  name?: string;
  range?: NativeRange;
};

type NativeClass = NativeSymbol & {
  methods?: NativeSymbol[];
  lcomScore?: number;
};

type NativeFileAnalysis = {
  file: string;
  loc: number;
  classes?: NativeClass[];
  functions?: NativeSymbol[];
};

type TreemapNode = {
  name: string;
  key?: string;
  path?: string;
  value?: number;
  lcom?: number;
  children?: TreemapNode[];
};

const SUPPORTED_LANGUAGES = new Set(['c', 'cpp', 'typescript']);
const SUPPORTED_EXTENSIONS = new Set(['.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx', '.ts']);
const metricsByDocument = new Map<string, Metric[]>();
const analysisByDocument = new Map<string, NativeFileAnalysis>();

let extensionContext: vscode.ExtensionContext;
let codeLensProvider: ReckonLensCodeLensProvider;
let output: vscode.OutputChannel;
let graphPanel: vscode.WebviewPanel | undefined;
let pendingTreemap: TreemapNode | undefined;
let lastMetric: Metric | undefined;
let lastAnalysis: NativeFileAnalysis | undefined;
let graphReady = false;
let statusBarItem: vscode.StatusBarItem;
let isWorkspaceMode = false;

export function activate(context: vscode.ExtensionContext): void {
  extensionContext = context;
  output = vscode.window.createOutputChannel('ReckonLens');
  codeLensProvider = new ReckonLensCodeLensProvider();
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBarItem.text = '$(graph) ReckonLens';
  statusBarItem.tooltip = 'Visualize ReckonLens workspace treemap';
  statusBarItem.command = 'reckonlens.visualizeWorkspace';
  statusBarItem.show();

  context.subscriptions.push(output);
  context.subscriptions.push(codeLensProvider);
  context.subscriptions.push(statusBarItem);
  context.subscriptions.push(
    vscode.languages.registerCodeLensProvider(
      [{ language: 'c', scheme: 'file' }, { language: 'cpp', scheme: 'file' }, { language: 'typescript', scheme: 'file' }],
      codeLensProvider,
    ),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('reckonlens.analyzeActiveFile', async () => {
      const editor = vscode.window.activeTextEditor;
      if (editor) {
        await analyzeDocument(editor.document);
      }
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('reckonlens.showMetric', (metric: Metric) => {
      void vscode.window.showInformationMessage(
        `LCOM: ${formatScore(metric.lcomScore)} | Dependencies: ${dependencyCount(metric)}`,
      );
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('reckonlens.showGraph', async (metric?: Metric) => {
      isWorkspaceMode = false;
      const analysis = await analysisForGraph(metric);
      if (!analysis) {
        void vscode.window.showWarningMessage('ReckonLens: no file analysis is available for the active editor.');
        return;
      }

      revealGraphPanel(context);
      renderTreemap(treemapFromFileAnalysis(analysis));
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('reckonlens.visualizeWorkspace', async () => {
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!root) {
        void vscode.window.showWarningMessage('ReckonLens: open a workspace folder before visualizing.');
        return;
      }

      isWorkspaceMode = true;
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'ReckonLens: Scanning Repository...',
          cancellable: false,
        },
        async () => {
          try {
            const files = await analyzeWorkspace(root);
            const tree = buildTreemapHierarchy(files, root);
            revealGraphPanel(context);
            renderTreemap(tree);
            output.appendLine(`Workspace visualization loaded ${files.length} file(s) from ${root}.`);
          } catch (error) {
            output.appendLine(`Workspace visualization failed: ${toErrorMessage(error)}`);
            void vscode.window.showErrorMessage(`ReckonLens: ${toErrorMessage(error)}`);
          }
        },
      );
    }),
  );

  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument((document) => {
      void analyzeDocument(document);
    }),
  );

  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((document) => {
      void analyzeDocument(document);
    }),
  );

  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (!editor) {
        return;
      }

      const analysis = analysisByDocument.get(editor.document.uri.toString());
      if (!isWorkspaceMode && analysis && graphPanel) {
        renderTreemap(treemapFromFileAnalysis(analysis));
      }
    }),
  );

  for (const document of vscode.workspace.textDocuments) {
    void analyzeDocument(document);
  }

  output.appendLine('ReckonLens activated. Run "ReckonLens: View Dependency Flow" or click the ReckonLens status-bar item.');
}

export function deactivate(): void {
  metricsByDocument.clear();
  analysisByDocument.clear();
  graphPanel?.dispose();
  graphPanel = undefined;
  pendingTreemap = undefined;
  lastMetric = undefined;
  lastAnalysis = undefined;
  graphReady = false;
  isWorkspaceMode = false;
}

async function analyzeDocument(document: vscode.TextDocument): Promise<void> {
  if (!shouldAnalyze(document)) {
    return;
  }

  try {
    const analysis = await analyzeFileRaw(document.fileName);
    const metrics = analysis ? metricsFromFileAnalysis(analysis).map(coerceMetric) : [];
    metricsByDocument.set(document.uri.toString(), metrics);
    if (analysis) {
      analysisByDocument.set(document.uri.toString(), analysis);
      lastAnalysis = analysis;
    } else {
      analysisByDocument.delete(document.uri.toString());
    }
    if (metrics.length > 0) {
      lastMetric = metrics[0];
      statusBarItem.text = `$(graph) ReckonLens ${dependencyCount(metrics[0])}`;
      output.appendLine(`Analysis produced ${metrics.length} metric(s) for ${document.fileName}.`);
      if (!isWorkspaceMode && graphPanel && analysis) {
        renderTreemap(treemapFromFileAnalysis(analysis));
      }
    } else {
      output.appendLine(`Analysis produced no metrics for ${document.fileName}.`);
    }
    codeLensProvider.refresh();
  } catch (error) {
    metricsByDocument.delete(document.uri.toString());
    codeLensProvider.refresh();
    output.appendLine(`Analysis failed for ${document.fileName}: ${toErrorMessage(error)}`);
  }
}

function revealGraphPanel(context: vscode.ExtensionContext): void {
  if (graphPanel) {
    graphPanel.reveal(vscode.ViewColumn.Beside);
    return;
  }

  graphReady = false;
  graphPanel = vscode.window.createWebviewPanel(
    'reckonlensDependencyFlow',
    'ReckonLens Dependency Flow',
    vscode.ViewColumn.Beside,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
    },
  );

  graphPanel.webview.html = getWebviewContent();
  graphPanel.webview.onDidReceiveMessage(
    (message: unknown) => {
      if (!isRecord(message) || typeof message.command !== 'string') {
        return;
      }

      if (message.command === 'ready') {
        graphReady = true;
        if (pendingTreemap) {
          postTreemap(pendingTreemap);
        }
        return;
      }

      if (message.command === 'openFile' && typeof message.path === 'string') {
        void vscode.workspace
          .openTextDocument(message.path)
          .then((document) => vscode.window.showTextDocument(document, {
            viewColumn: vscode.ViewColumn.One,
            preserveFocus: true,
          }));
      }
    },
    undefined,
    context.subscriptions,
  );
  graphPanel.onDidDispose(
    () => {
      graphPanel = undefined;
      pendingTreemap = undefined;
      graphReady = false;
    },
    undefined,
    context.subscriptions,
  );
}

function renderTreemap(tree: TreemapNode): void {
  pendingTreemap = tree;
  output.appendLine(`Rendering treemap for ${tree.name}.`);

  if (!graphPanel || !graphReady) {
    return;
  }

  postTreemap(tree);
}

function postTreemap(tree: TreemapNode): void {
  void graphPanel?.webview.postMessage({ command: 'renderTreemap', tree });
}

export async function analyzeFile(filePath: string): Promise<Metric[]> {
  const analysis = await analyzeFileRaw(filePath);
  return analysis ? metricsFromFileAnalysis(analysis) : [];
}

async function analyzeFileRaw(filePath: string): Promise<NativeFileAnalysis | undefined> {
  const files = await runReckoner(filePath);
  return files.find((file) => samePath(file.file, filePath)) ?? files[0];
}

async function analyzeWorkspace(rootPath: string): Promise<NativeFileAnalysis[]> {
  return runReckoner(rootPath);
}

function runReckoner(targetPath: string): Promise<NativeFileAnalysis[]> {
  const binaryPath = resolveReckonerBinary(extensionContext.extensionPath);

  return new Promise<NativeFileAnalysis[]>((resolve, reject) => {
    const child = spawn(binaryPath, [targetPath], {
      cwd: extensionContext.extensionPath,
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timeout: NodeJS.Timeout | undefined;

    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timeout) {
        clearTimeout(timeout);
      }
      reject(error);
    };

    const succeed = (files: NativeFileAnalysis[]): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timeout) {
        clearTimeout(timeout);
      }
      resolve(files);
    };

    timeout = setTimeout(() => {
      child.kill();
      fail(new Error('native parser timed out'));
    }, 30_000);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < 8192) {
        stderr += chunk;
      }
    });

    child.on('error', (error) => {
      fail(error);
    });

    child.on('close', (code, signal) => {
      if (code !== 0) {
        fail(new Error(`native parser exited with code ${code ?? 'null'} signal ${signal ?? 'null'}: ${stderr.trim()}`));
        return;
      }

      try {
        const payload: unknown = JSON.parse(stdout);
        succeed(normalizeNativeFiles(payload));
      } catch (error) {
        fail(new Error(`invalid native parser JSON: ${toErrorMessage(error)}`));
      }
    });
  });
}

function resolveReckonerBinary(extensionRoot: string): string {
  const platform = os.platform();
  const arch = os.arch();

  if (platform === 'win32') {
    if (arch !== 'x64') {
      throw new Error(`unsupported Windows architecture: ${arch}`);
    }
    return path.join(extensionRoot, 'bin', 'win32', 'reckoner.exe');
  }

  if (platform === 'darwin') {
    if (arch === 'arm64') {
      return path.join(extensionRoot, 'bin', 'darwin', 'reckoner-arm64');
    }
    if (arch === 'x64') {
      return path.join(extensionRoot, 'bin', 'darwin', 'reckoner-x64');
    }
    throw new Error(`unsupported macOS architecture: ${arch}`);
  }

  throw new Error(`unsupported platform: ${platform}`);
}

class ReckonLensCodeLensProvider implements vscode.CodeLensProvider {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.emitter.event;

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const metrics = metricsByDocument.get(document.uri.toString()) ?? [];

    return metrics.map((metric) => {
      const line = normalizeLine(metric.lineNumber, document.lineCount);
      const position = new vscode.Position(line, 0);
      const range = new vscode.Range(position, position);

      return new vscode.CodeLens(range, {
        title: `⚡ LCOM: ${formatScore(metric.lcomScore)} | ${dependencyCount(metric)} Dependencies`,
        command: 'reckonlens.showGraph',
        arguments: [metric],
      });
    });
  }

  refresh(): void {
    this.emitter.fire();
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

function shouldAnalyze(document: vscode.TextDocument): boolean {
  return (
    document.uri.scheme === 'file' &&
    (SUPPORTED_LANGUAGES.has(document.languageId) || SUPPORTED_EXTENSIONS.has(path.extname(document.fileName).toLowerCase()))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function normalizeNativeFiles(payload: unknown): NativeFileAnalysis[] {
  const rawFiles = Array.isArray(payload) ? payload : [payload];

  return rawFiles.flatMap((value): NativeFileAnalysis[] => {
    if (!isRecord(value) || typeof value.file !== 'string') {
      return [];
    }

    return [{
      file: value.file,
      loc: typeof value.loc === 'number' && Number.isFinite(value.loc) ? Math.max(1, value.loc) : 1,
      classes: Array.isArray(value.classes) ? value.classes.map(normalizeNativeClass).filter(isDefined) : [],
      functions: Array.isArray(value.functions) ? value.functions.map(normalizeNativeSymbol).filter(isDefined) : [],
    }];
  });
}

function normalizeNativeClass(value: unknown): NativeClass | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  return {
    name: typeof value.name === 'string' ? value.name : undefined,
    range: normalizeNativeRange(value.range),
    methods: Array.isArray(value.methods) ? value.methods.map(normalizeNativeSymbol).filter(isDefined) : [],
    lcomScore: typeof value.lcomScore === 'number' && Number.isFinite(value.lcomScore) ? value.lcomScore : undefined,
  };
}

function normalizeNativeSymbol(value: unknown): NativeSymbol | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  return {
    name: typeof value.name === 'string' ? value.name : undefined,
    range: normalizeNativeRange(value.range),
  };
}

function normalizeNativeRange(value: unknown): NativeRange | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const start = isRecord(value.start) ? value.start : undefined;
  const end = isRecord(value.end) ? value.end : undefined;

  return {
    start: {
      line: typeof start?.line === 'number' ? start.line : undefined,
      column: typeof start?.column === 'number' ? start.column : undefined,
    },
    end: {
      line: typeof end?.line === 'number' ? end.line : undefined,
      column: typeof end?.column === 'number' ? end.column : undefined,
    },
  };
}

function metricsFromFileAnalysis(analysis: NativeFileAnalysis): Metric[] {
  const classMetrics = (analysis.classes ?? []).map((klass) => coerceMetric({
    name: klass.name || path.basename(analysis.file),
    filePath: analysis.file,
    lineNumber: klass.range?.start?.line ?? 1,
    lcomScore: classLcom(klass),
    dependencies: (klass.methods ?? []).map((method) => method.name || 'anonymous').filter(Boolean),
  }));

  if (classMetrics.length > 0) {
    return classMetrics;
  }

  const functions = analysis.functions ?? [];
  if (functions.length > 0) {
    return [coerceMetric({
      name: path.basename(analysis.file),
      filePath: analysis.file,
      lineNumber: functions[0].range?.start?.line ?? 1,
      lcomScore: 0,
      dependencies: functions.map((fn) => fn.name || 'anonymous').filter(Boolean),
    })];
  }

  return [];
}

function samePath(left: string, right: string): boolean {
  return path.resolve(left) === path.resolve(right);
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}

function normalizeLine(lineNumber: number, lineCount: number): number {
  const line = lineNumber > 0 ? lineNumber - 1 : 0;
  return Math.min(Math.max(line, 0), Math.max(lineCount - 1, 0));
}

function formatScore(score: number): string {
  return score.toFixed(2);
}

function dependencyCount(metric: Metric): number {
  if (Array.isArray(metric.dependencies)) {
    return metric.dependencies.length;
  }

  if (typeof metric.dependencies === 'number' && Number.isFinite(metric.dependencies)) {
    return Math.max(0, metric.dependencies);
  }

  return 0;
}

function coerceMetric(metric: Metric): Metric {
  return {
    name: metric.name,
    filePath: metric.filePath,
    lineNumber: Number.isFinite(metric.lineNumber) ? metric.lineNumber : 1,
    lcomScore: Number.isFinite(metric.lcomScore) ? metric.lcomScore : 0,
    dependencies: normalizeDependencies(metric.dependencies),
  };
}

function normalizeDependencies(dependencies: Metric['dependencies']): string[] {
  if (Array.isArray(dependencies)) {
    return dependencies.map(String).filter(Boolean);
  }

  if (typeof dependencies === 'number' && Number.isFinite(dependencies)) {
    return Array.from(
      { length: Math.max(0, dependencies) },
      (_, index) => `Dependency ${index + 1}`,
    );
  }

  return [];
}

async function metricForActiveEditor(): Promise<Metric | undefined> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    return undefined;
  }

  const cachedMetric = metricsByDocument.get(editor.document.uri.toString())?.[0];
  if (cachedMetric) {
    return cachedMetric;
  }

  if (!shouldAnalyze(editor.document)) {
    return lastMetric;
  }

  await analyzeDocument(editor.document);
  return metricsByDocument.get(editor.document.uri.toString())?.[0] ?? lastMetric;
}

async function analysisForGraph(metric?: Metric): Promise<NativeFileAnalysis | undefined> {
  if (metric?.filePath) {
    const analysis = await analyzeFileRaw(metric.filePath);
    if (analysis) {
      return analysis;
    }
  }

  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    return lastAnalysis;
  }

  const cachedAnalysis = analysisByDocument.get(editor.document.uri.toString());
  if (cachedAnalysis) {
    return cachedAnalysis;
  }

  if (!shouldAnalyze(editor.document)) {
    return lastAnalysis;
  }

  await analyzeDocument(editor.document);
  return analysisByDocument.get(editor.document.uri.toString()) ?? lastAnalysis;
}

function emptyMetric(): Metric {
  return {
    name: 'Root',
    lineNumber: 1,
    lcomScore: 0,
    dependencies: [],
  };
}

function metricFromClassNode(value: unknown): Metric[] {
  if (!isRecord(value)) {
    return [];
  }

  const range = value.range;
  const start = isRecord(range) ? range.start : undefined;
  const methods = Array.isArray(value.methods) ? value.methods : [];

  return [{
    name: typeof value.name === 'string' && value.name.length > 0 ? value.name : 'Root',
    lineNumber: isRecord(start) && typeof start.line === 'number' ? start.line : 1,
    lcomScore: 0,
    dependencies: methods
      .map((method) => isRecord(method) && typeof method.name === 'string' ? method.name : undefined)
      .filter((name): name is string => Boolean(name)),
  }];
}

function metricFromFunctionNodes(values: unknown[]): Metric[] {
  const dependencies = values
    .map((value) => isRecord(value) && typeof value.name === 'string' ? value.name : undefined)
    .filter((name): name is string => Boolean(name));

  if (dependencies.length === 0) {
    return [];
  }

  const first = values.find(isRecord);
  const range = first?.range;
  const start = isRecord(range) ? range.start : undefined;

  return [{
    name: 'Free Functions',
    lineNumber: isRecord(start) && typeof start.line === 'number' ? start.line : 1,
    lcomScore: 0,
    dependencies,
  }];
}

function buildTreemapHierarchy(files: NativeFileAnalysis[], rootPath: string): TreemapNode {
  const root: TreemapNode = { name: path.basename(rootPath) || 'Workspace', path: rootPath, children: [] };

  for (const file of files) {
    const relative = path.relative(rootPath, file.file);
    const parts = relative && !relative.startsWith('..') ? relative.split(path.sep).filter(Boolean) : [path.basename(file.file)];
    let cursor = root;

    for (let i = 0; i < parts.length; ++i) {
      const part = parts[i];
      const isFile = i === parts.length - 1;
      cursor.children ??= [];

      let child = cursor.children.find((node) => node.name === part);
      if (!child) {
        child = isFile ? treemapFromFileAnalysis(file) : { name: part, children: [] };
        child.name = part;
        cursor.children.push(child);
      }

      cursor = child;
    }
  }

  annotateFolderScores(root);
  return root;
}

function treemapFromFileAnalysis(analysis: NativeFileAnalysis): TreemapNode {
  const fileNode: TreemapNode = {
    name: path.basename(analysis.file),
    key: analysis.file,
    path: analysis.file,
    value: Math.max(1, analysis.loc),
    lcom: fileLcom(analysis),
    children: [],
  };

  let occupiedLoc = 0;

  for (const [classIndex, klass] of (analysis.classes ?? []).entries()) {
    const classLoc = rangeLoc(klass.range);
    const className = klass.name || 'Anonymous Class';
    const classNode: TreemapNode = {
      name: className,
      key: `${analysis.file}#class:${classIndex}:${className}`,
      path: analysis.file,
      value: classLoc,
      lcom: classLcom(klass),
      children: [],
    };

    let methodLocTotal = 0;
    for (const [methodIndex, method] of (klass.methods ?? []).entries()) {
      const methodLoc = rangeLoc(method.range);
      const methodName = method.name || 'anonymous()';
      methodLocTotal += methodLoc;
      classNode.children?.push({
        name: methodName,
        key: `${analysis.file}#class:${classIndex}:method:${methodIndex}:${methodName}`,
        path: analysis.file,
        value: methodLoc,
        lcom: classNode.lcom,
      });
    }

    const classBodyLoc = Math.max(0, classLoc - methodLocTotal);
    if (classBodyLoc > 0) {
      classNode.children?.push({
        name: 'Class Body',
        key: `${analysis.file}#class:${classIndex}:body`,
        value: classBodyLoc,
        lcom: classNode.lcom,
      });
    }

    occupiedLoc += classLoc;
    fileNode.children?.push(classNode);
  }

  for (const [functionIndex, fn] of (analysis.functions ?? []).entries()) {
    const functionLoc = rangeLoc(fn.range);
    const functionName = fn.name || 'anonymous()';
    occupiedLoc += functionLoc;
    fileNode.children?.push({
      name: functionName,
      key: `${analysis.file}#function:${functionIndex}:${functionName}`,
      path: analysis.file,
      value: functionLoc,
      lcom: 0,
    });
  }

  const globalScopeLoc = Math.max(0, analysis.loc - occupiedLoc);
  if (globalScopeLoc > 0) {
    fileNode.children?.push({
      name: 'Global Scope',
      key: `${analysis.file}#global`,
      value: globalScopeLoc,
      lcom: fileNode.lcom,
    });
  }

  return fileNode;
}

function rangeLoc(range: NativeRange | undefined): number {
  const start = range?.start?.line;
  const end = range?.end?.line;
  if (typeof start !== 'number' || typeof end !== 'number' || end < start) {
    return 1;
  }

  return Math.max(1, end - start + 1);
}

function fileLcom(file: NativeFileAnalysis): number {
  const classes = file.classes ?? [];
  if (classes.length === 0) {
    return 0;
  }

  const total = classes.reduce((sum, klass) => sum + classLcom(klass), 0);
  return clamp01(total / classes.length);
}

function classLcom(klass: NativeClass): number {
  if (typeof klass.lcomScore === 'number' && Number.isFinite(klass.lcomScore)) {
    return clamp01(klass.lcomScore);
  }

  const methodCount = klass.methods?.length ?? 0;
  return clamp01(methodCount / 10);
}

function annotateFolderScores(node: TreemapNode): { score: number; leaves: number } {
  if (!node.children || node.children.length === 0) {
    return { score: node.lcom ?? 0, leaves: 1 };
  }

  const aggregate = node.children
    .map(annotateFolderScores)
    .reduce(
      (acc, child) => ({
        score: acc.score + child.score * child.leaves,
        leaves: acc.leaves + child.leaves,
      }),
      { score: 0, leaves: 0 },
    );

  node.lcom = aggregate.leaves > 0 ? aggregate.score / aggregate.leaves : 0;
  return { score: node.lcom, leaves: Math.max(aggregate.leaves, 1) };
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getWebviewContent(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src https://d3js.org 'unsafe-inline'; style-src 'unsafe-inline';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>ReckonLens Workspace Treemap</title>
  <style>
    html,
    body {
      width: 100%;
      height: 100%;
      margin: 0;
      padding: 0;
      overflow: hidden;
      background: var(--vscode-editor-background);
      color: var(--vscode-editor-foreground);
      font-family: var(--vscode-font-family);
    }

    #breadcrumbs {
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      height: 34px;
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 0 10px;
      box-sizing: border-box;
      background: var(--vscode-editorGroupHeader-tabsBackground);
      border-bottom: 1px solid var(--vscode-editorGroup-border);
      color: var(--vscode-editor-foreground);
      font-size: 12px;
      z-index: 2;
      white-space: nowrap;
      overflow: hidden;
    }

    .crumb {
      color: var(--vscode-textLink-foreground);
      cursor: pointer;
      flex: 0 1 auto;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 220px;
    }

    .crumb.current {
      color: var(--vscode-editor-foreground);
      cursor: default;
    }

    .separator {
      color: var(--vscode-descriptionForeground);
      flex: 0 0 auto;
    }

    #treemap {
      width: 100vw;
      height: calc(100vh - 34px);
      margin-top: 34px;
      background: var(--vscode-editor-background);
    }

    #empty {
      position: absolute;
      inset: 0;
      display: grid;
      place-items: center;
      color: var(--vscode-descriptionForeground);
      font-size: 13px;
      pointer-events: none;
    }

    #empty.hidden {
      display: none;
    }
  </style>
</head>
<body>
  <div id="breadcrumbs">Workspace</div>
  <svg id="treemap"></svg>
  <div id="empty">No repository metrics loaded yet. Run ReckonLens: Visualize Workspace.</div>
  <script src="https://d3js.org/d3.v7.min.js"></script>
  <script>
    const vscode = acquireVsCodeApi();
    const svg = d3.select('#treemap');
    const breadcrumbs = document.getElementById('breadcrumbs');
    const emptyState = document.getElementById('empty');
    const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    const colors = {
      background: cssVar('--vscode-editor-background'),
      foreground: cssVar('--vscode-editor-foreground'),
      border: cssVar('--vscode-editor-background'),
      folder: cssVar('--vscode-editorGroupHeader-tabsBackground'),
      folderBorder: cssVar('--vscode-editorGroup-border') || cssVar('--vscode-editorLineNumber-foreground')
    };

    let rootNode = null;
    let currentNode = null;
    let colorScale = null;

    window.addEventListener('message', (event) => {
      const message = event.data;
      if (!message || message.command !== 'renderTreemap') {
        return;
      }

      renderTreemap(message.tree);
    });

    window.addEventListener('resize', () => {
      if (currentNode) {
        draw(currentNode, false);
      }
    });

    function renderTreemap(tree) {
      window.currentTree = tree;
      rootNode = d3.hierarchy(tree)
        .sum((node) => node.children ? 0 : Math.max(1, Number(node.value) || 0))
        .sort((a, b) => b.value - a.value);

      currentNode = rootNode;
      draw(currentNode, false);
    }

    function draw(viewNode, animate) {
      const width = Math.max(1, document.body.clientWidth);
      const height = Math.max(1, document.body.clientHeight - 34);
      svg.attr('viewBox', [0, 0, width, height]);

      const children = viewNode.children || [];
      emptyState.classList.toggle('hidden', children.length > 0);
      renderBreadcrumbs(viewNode);

      const layoutRoot = d3.hierarchy(viewNode.data)
        .sum((node) => node.children ? 0 : Math.max(1, Number(node.value) || 0))
        .sort((a, b) => b.value - a.value);
      d3.treemap()
        .size([width, height])
        .paddingOuter(2)
        .paddingInner(2)
        .round(true)(layoutRoot);

      const sourceByKey = new Map();
      for (const node of viewNode.children || []) {
        sourceByKey.set(tileKeyFromData(node.data), node);
      }

      const nodes = layoutRoot.children || [];
      const maxLoc = d3.max(nodes, (node) => node.value) || 1;
      colorScale = d3.scaleSequentialPow(d3.interpolateYlOrRd)
        .exponent(0.5)
        .domain([0, maxLoc]);
      const transition = svg.transition().duration(animate ? 750 : 0);

      const groups = svg.selectAll('g.tile')
        .data(nodes, (node) => tileKeyFromData(node.data));

      groups.exit()
        .transition(transition)
        .style('opacity', 0)
        .remove();

      const entered = groups.enter()
        .append('g')
        .attr('class', 'tile')
        .style('opacity', 0)
        .on('click', (event, node) => {
          const source = sourceByKey.get(tileKeyFromData(node.data));
          if (!source) {
            return;
          }

          if (source.children && source.children.length > 0) {
            currentNode = source;
            draw(source, true);
            return;
          }

          if (source.data.path) {
            vscode.postMessage({ command: 'openFile', path: source.data.path });
          }
        });

      entered.append('rect');
      entered.append('title');
      entered.append('text')
        .attr('class', 'label')
        .attr('x', 8)
        .attr('y', 18)
        .attr('pointer-events', 'none');

      const merged = entered.merge(groups)
        .style('cursor', (node) => node.children ? 'zoom-in' : 'pointer');

      merged.transition(transition)
        .style('opacity', 1)
        .attr('transform', (node) => 'translate(' + node.x0 + ',' + node.y0 + ')');

      merged.select('rect')
        .transition(transition)
        .attr('width', (node) => Math.max(0, node.x1 - node.x0))
        .attr('height', (node) => Math.max(0, node.y1 - node.y0))
        .attr('fill', (node) => colorScale(node.value || 0))
        .attr('fill-opacity', (node) => node.children ? 0.85 : 1)
        .attr('stroke', (node) => node.children ? colors.folderBorder : colors.border)
        .attr('stroke-width', (node) => node.children ? 2 : 1);

      merged.select('title')
        .text((node) => {
          const score = Number(node.data.lcom) || 0;
          const kind = node.children ? 'Directory' : 'File';
          return kind + ': ' + nodePathFromData(node) +
            '\\nExact LOC: ' + Math.round(node.value || 0) +
            '\\nLCOM: ' + score.toFixed(2);
        });

      merged.select('text.label')
        .attr('fill', colors.foreground)
        .attr('font-size', 12)
        .attr('font-family', 'var(--vscode-font-family)')
        .text((node) => node.children ? '▸ ' + node.data.name : node.data.name)
        .each(function(node) {
          const width = node.x1 - node.x0;
          if (width < 48 || node.y1 - node.y0 < 24) {
            d3.select(this).style('display', 'none');
          } else {
            d3.select(this).style('display', null);
          }
        });
    }

    function renderBreadcrumbs(viewNode) {
      breadcrumbs.replaceChildren();
      const chain = viewNode.ancestors().reverse();

      chain.forEach((node, index) => {
        if (index > 0) {
          const separator = document.createElement('span');
          separator.className = 'separator';
          separator.textContent = '/';
          breadcrumbs.appendChild(separator);
        }

        const crumb = document.createElement('span');
        crumb.className = index === chain.length - 1 ? 'crumb current' : 'crumb';
        crumb.textContent = index === 0 ? (node.data.name || 'Workspace') : node.data.name;
        if (index !== chain.length - 1) {
          crumb.addEventListener('click', () => {
            currentNode = node;
            draw(node, true);
          });
        }
        breadcrumbs.appendChild(crumb);
      });
    }

    function nodePathFromData(node) {
      return node.ancestors().reverse().map((item) => item.data.name).join('/');
    }

    function tileKeyFromData(data) {
      return data.key || data.path || data.name;
    }

    vscode.postMessage({ command: 'ready' });
  </script>
</body>
</html>`;
}
