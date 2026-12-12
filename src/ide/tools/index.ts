/** The IDE MCP server's tool set. */
import type { McpTool } from "../protocol";
import type { ToolDeps } from "./common";
import { editTools } from "./edit";
import { navigationTools } from "./navigation";
import { workspaceTools } from "./workspace";

export type { ToolDeps } from "./common";

export const IDE_INSTRUCTIONS =
  "Tools from the user's VS Code window. Prefer them to shell commands for editor state: " +
  "read_file sees unsaved changes, apply_edit edits through the editor (undoable, shown live), " +
  "get_diagnostics gives language-server errors without a build, and find_definition, find_references, " +
  "rename_symbol and code_actions use the language servers. Relative paths resolve against every workspace folder.";

export function createIdeTools(deps: ToolDeps = {}): McpTool[] {
  return [...navigationTools(), ...editTools(deps), ...workspaceTools()];
}
