// voxwm companion for VS Code. Plain JavaScript, no build step.
// Each window listens on $XDG_RUNTIME_DIR/voxwm-vscode-<pid>.sock (owner-only). A request is one
// line of JSON {"method", "params"}; the reply is one line {"ok": true, "result"} or
// {"ok": false, "error"}. It reads editors and file names only, never file contents.

const vscode = require("vscode");
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");

/** Commands voxwm may run to focus a chat panel; nothing else can be run through the socket. */
const FOCUS_COMMANDS = new Set(["claude-vscode.focus", "workbench.action.chat.open"]);
const EXCLUDE = "**/{node_modules,.git,dist,out,build,.venv,venv,__pycache__,.next,target}/**";
const MAX_LINE = 64 * 1024;

function tabInfo(tab, group) {
  const input = tab.input;
  const base = {
    label: tab.label,
    active: tab.isActive,
    dirty: tab.isDirty,
    column: group.viewColumn,
  };
  if (
    input instanceof vscode.TabInputText ||
    input instanceof vscode.TabInputCustom ||
    input instanceof vscode.TabInputNotebook
  ) {
    return { ...base, kind: "file", path: input.uri.scheme === "file" ? input.uri.fsPath : "" };
  }
  if (input instanceof vscode.TabInputWebview) {
    return { ...base, kind: "webview", viewType: input.viewType, path: "" };
  }
  return { ...base, kind: "other", path: "" };
}

function state() {
  const editors = vscode.window.tabGroups.all.flatMap((g) => g.tabs.map((t) => tabInfo(t, g)));
  const active = vscode.window.activeTextEditor;
  const group = vscode.window.tabGroups.activeTabGroup;
  const activeTab = group.activeTab ? tabInfo(group.activeTab, group) : undefined;
  return {
    pid: process.pid,
    focused: vscode.window.state.focused,
    folders: (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
    workspaceName: vscode.workspace.name ?? "",
    editors,
    activeTab,
    active:
      active && active.document.uri.scheme === "file"
        ? { path: active.document.uri.fsPath, line: active.selection.active.line + 1 }
        : undefined,
  };
}

async function files({ limit = 5000 } = {}) {
  const found = await vscode.workspace.findFiles(
    "**/*",
    EXCLUDE,
    Math.min(Number(limit) || 5000, 20000),
  );
  return found.filter((u) => u.scheme === "file").map((u) => u.fsPath);
}

async function symbols({ query }) {
  if (typeof query !== "string" || !query) return [];
  const found =
    (await vscode.commands.executeCommand("vscode.executeWorkspaceSymbolProvider", query)) ?? [];
  return found.slice(0, 50).map((s) => ({
    name: s.name,
    container: s.containerName ?? "",
    kind: vscode.SymbolKind[s.kind] ?? "",
    path: s.location.uri.fsPath,
    line: s.location.range.start.line + 1,
  }));
}

async function open({ path: file, line, column, viewColumn }) {
  let editor;
  if (typeof file === "string" && file) {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    editor = await vscode.window.showTextDocument(
      doc,
      viewColumn ? { viewColumn, preserveFocus: false } : { preserveFocus: false },
    );
  } else {
    editor = vscode.window.activeTextEditor;
    if (!editor) throw new Error("no editor is open");
  }
  if (Number.isInteger(line) && line > 0) {
    const l = Math.min(line - 1, editor.document.lineCount - 1);
    const c = Number.isInteger(column) && column > 0 ? column - 1 : 0;
    const pos = new vscode.Position(l, c);
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(
      new vscode.Range(pos, pos),
      vscode.TextEditorRevealType.InCenterIfOutsideViewport,
    );
  }
  return { path: editor.document.uri.fsPath, line: editor.selection.active.line + 1 };
}

async function focusChat({ command }) {
  if (!FOCUS_COMMANDS.has(command)) throw new Error(`command not allowed: ${command}`);
  await vscode.commands.executeCommand(command);
  return {};
}

const METHODS = { state: async () => state(), files, symbols, open, focusChat };

async function handle(line) {
  try {
    const { method, params } = JSON.parse(line);
    const fn = Object.hasOwn(METHODS, method) ? METHODS[method] : undefined;
    if (!fn) throw new Error(`unknown method: ${method}`);
    return { ok: true, result: await fn(params ?? {}) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

function activate(context) {
  const dir = process.env.VOXWM_VSCODE_DIR || process.env.XDG_RUNTIME_DIR;
  if (!dir) return;
  const socketPath = path.join(dir, `voxwm-vscode-${process.pid}.sock`);
  try {
    fs.unlinkSync(socketPath);
  } catch {}
  const server = net.createServer((socket) => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    socket.on("data", async (chunk) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE) return socket.destroy();
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      const line = buffer.slice(0, end);
      buffer = "";
      socket.end(`${JSON.stringify(await handle(line))}\n`);
    });
  });
  server.on("error", () => {});
  server.listen(socketPath, () => {
    try {
      fs.chmodSync(socketPath, 0o600);
    } catch {}
  });
  context.subscriptions.push({
    dispose() {
      server.close();
      try {
        fs.unlinkSync(socketPath);
      } catch {}
    },
  });
}

function deactivate() {}
module.exports = { activate, deactivate };
