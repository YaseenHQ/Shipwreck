/** Workspace-wide tools: tasks and text search. */
import * as cp from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { McpTool } from "../protocol";
import { type Args, ToolError, bool, cap, int, rel, str } from "./common";

const DEFAULT_TASK_WAIT_S = 60;
const MAX_TASK_WAIT_S = 300;

function taskLabel(t: vscode.Task): string {
  return typeof t.source === "string" && t.source !== "Workspace" ? `${t.source}: ${t.name}` : t.name;
}

/** VS Code ships ripgrep with the app; `findTextInFiles` is not available to extensions. */
export function bundledRipgrep(appRoot: string = vscode.env.appRoot): string | undefined {
  const exe = process.platform === "win32" ? "rg.exe" : "rg";
  for (const base of ["node_modules", "node_modules.asar.unpacked"]) {
    const p = path.join(appRoot, base, "@vscode", "ripgrep", "bin", exe);
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

/** Parses ripgrep `path:line:column:text` lines (a Windows drive colon is not a separator). */
export function parseRipgrepLine(line: string): { file: string; line: number; column: number; text: string } | undefined {
  const m = /^(.+?):(\d+):(\d+):(.*)$/.exec(line);
  return m ? { file: m[1], line: Number(m[2]), column: Number(m[3]), text: m[4] } : undefined;
}

export function workspaceTools(): McpTool[] {
  return [
    {
      name: "run_task",
      description:
        "Run a task the workspace defines (tasks.json, npm scripts and other task providers) and wait for it to finish. " +
        "Problems it reports show up in get_diagnostics. Call without a name to list the tasks.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: 'Task name or "source: name" as listed' },
          timeoutSeconds: { type: "integer", description: `How long to wait (default ${DEFAULT_TASK_WAIT_S}, max ${MAX_TASK_WAIT_S})` },
        },
      },
      budgetMs: (args) => (Math.min(Number(args.timeoutSeconds) || DEFAULT_TASK_WAIT_S, MAX_TASK_WAIT_S) + 10) * 1000,
      async run(args: Args, ctx) {
        const name = str(args, "name");
        const wait = Math.min(int(args, "timeoutSeconds") ?? DEFAULT_TASK_WAIT_S, MAX_TASK_WAIT_S);
        const tasks = await vscode.tasks.fetchTasks();
        if (!name) return tasks.length ? cap(tasks.map(taskLabel), "tasks") : "The workspace defines no tasks.";
        const want = name.toLowerCase();
        const task = tasks.find((t) => taskLabel(t).toLowerCase() === want) ?? tasks.find((t) => t.name.toLowerCase() === want);
        if (!task) throw new ToolError(`No task named "${name}". Tasks:\n${cap(tasks.map(taskLabel), "tasks")}`);
        const execution = await vscode.tasks.executeTask(task);
        if (task.isBackground) return `Started background task "${taskLabel(task)}"; it keeps running.`;
        const subs: vscode.Disposable[] = [];
        try {
          const code = await new Promise<number | undefined | "timeout" | "cancelled">((resolve) => {
            subs.push(
              vscode.tasks.onDidEndTaskProcess((e) => e.execution === execution && resolve(e.exitCode)),
              vscode.tasks.onDidEndTask((e) => e.execution === execution && resolve(undefined)),
            );
            const t = setTimeout(() => resolve("timeout"), wait * 1000);
            subs.push({ dispose: () => clearTimeout(t) });
            ctx.signal.addEventListener("abort", () => resolve("cancelled"), { once: true });
          });
          if (code === "timeout") return `Task "${taskLabel(task)}" is still running after ${wait} s.`;
          if (code === "cancelled") return `Stopped waiting for "${taskLabel(task)}"; it keeps running.`;
          return `Task "${taskLabel(task)}" finished${code === undefined ? "" : ` with exit code ${code}`}.`;
        } finally {
          subs.forEach((s) => s.dispose());
        }
      },
    },
    {
      name: "search_text",
      description:
        "Search file contents across the workspace folders with ripgrep, honouring .gitignore. Returns path:line:column matches.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Text to find (a regular expression when isRegex is true)" },
          isRegex: { type: "boolean", description: "Treat query as a regular expression (default false)" },
          caseSensitive: { type: "boolean", description: "Match case (default: only when the query has capitals)" },
          include: { type: "string", description: 'Glob of files to search, such as "src/**/*.ts"' },
          maxResults: { type: "integer", description: "Stop after this many matches (default 200, max 1000)" },
        },
        required: ["query"],
      },
      async run(args: Args, ctx) {
        const query = str(args, "query", true);
        const max = Math.min(int(args, "maxResults") ?? 200, 1000);
        const roots = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === "file").map((f) => f.uri.fsPath);
        if (!roots.length) throw new ToolError("No folder is open.");
        const rg = bundledRipgrep();
        if (!rg) throw new ToolError("Text search is unavailable: the editor's ripgrep was not found.");
        const caseSensitive = bool(args, "caseSensitive");
        const include = str(args, "include");
        const rgArgs = [
          "--line-number", "--column", "--no-heading", "--color", "never",
          "--max-columns", "300", "--max-columns-preview", "--max-count", "100",
          ...(bool(args, "isRegex") ? [] : ["--fixed-strings"]),
          ...(caseSensitive === undefined ? ["--smart-case"] : caseSensitive ? ["--case-sensitive"] : ["--ignore-case"]),
          ...(include ? ["--glob", include] : []),
          "--regexp", query, "--", ...roots,
        ];
        const hits: string[] = [];
        let truncated = false;
        await new Promise<void>((resolve, reject) => {
          const child = cp.spawn(rg, rgArgs, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
          let rest = "";
          let err = "";
          const stop = () => child.kill();
          ctx.signal.addEventListener("abort", stop, { once: true });
          child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
            const lines = (rest + chunk).split("\n");
            rest = lines.pop() ?? "";
            for (const l of lines) {
              const hit = parseRipgrepLine(l.replace(/\r$/, ""));
              if (!hit) continue;
              if (hits.length >= max) {
                truncated = true;
                stop();
                return;
              }
              hits.push(`${rel(vscode.Uri.file(hit.file))}:${hit.line}:${hit.column}  ${hit.text.trim()}`);
            }
          });
          child.stderr.setEncoding("utf8").on("data", (c: string) => (err += c));
          child.on("error", reject);
          child.on("close", (code) => {
            ctx.signal.removeEventListener("abort", stop);
            // 0: matches, 1: none, killed: we stopped it; 2 with output is a partial error (unreadable file).
            if (code === 2 && !hits.length) reject(new ToolError(`Search failed: ${err.trim().split("\n")[0] ?? "ripgrep error"}`));
            else resolve();
          });
        });
        if (!hits.length) return `No matches for "${query}".`;
        return hits.join("\n") + (truncated ? `\n… stopped at ${max} matches; narrow the query or use include` : "");
      },
    },
  ];
}
