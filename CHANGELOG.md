# Changelog

## 0.1.2

Security fixes. Some of them change how Shipwreck behaves.

- `shipwreck.customAgents`, `shipwreck.mcpServers`, `shipwreck.registryUrl` and `shipwreck.autoApprovePermissions` only apply from user settings. A workspace's `.vscode/settings.json` can no longer set them. Move any workspace values to your user settings.
- Agents and helper tools start from folders on your PATH only. An executable in the open folder never runs in place of the real one.
- Binary agents start from the command saved when they were installed, and only from inside their install folder. If one fails to start with a message about its install folder, reinstall it.
- Agent downloads use HTTPS only, including redirects.
- Images from the web in agent replies show as links. Data images in replies still show.
- Links in the chat open only if they are http or https.
- The permission notification for a chat running in the background names the agent and shows the command it wants to run.
- Undo only covers files in your workspace folders, and only when Shipwreck read the file before the agent changed it. A link inside the workspace that points outside no longer counts as a workspace file.
- The `vscode` MCP server only reads files in your workspace folders or open in the editor.
## 0.1.1

First public release.

- Chat with any Agent Client Protocol (ACP) agent in one VS Code panel all your ACP stuff - Claude, Codex, OpenCode, Droid, and the rest of the ACP registry.
- Agent catalog with one-click install from the ACP registry for `npx`, `uvx`, and binary agents, with checksum verification for binaries. Custom local agents go in `shipwreck.customAgents`. ill make this later on with better GUI on a lter update in future, but ACP registry has most of what i use at the momentt.
- One model menu for agent, model, and reasoning effort. Search finds models across every installed agent, favorites sit at the top, and `Ctrl+1` to `Ctrl+9` pick a model while the menu is open.
- Tool calls, terminal output, plans, and permission requests stream into the chat as cards. Edits open in the VS Code diff editor.
- A Changes card after each turn lists every file the agent changed, with Review and Undo. Git snapshots back it, and it also works in folders that are not Git repositories. The Edits bar collects unreviewed changes across turns.
- The message box shows the file you're on, or its selected lines, and sends it with your message. File chips show problem counts and Git status. **Shipwreck: Add Symbol to Chat** and `Alt+K` attach code from the editor.
- Paste or drop images and files into the message box.
- Threads with history, plus import of sessions the agent started outside VS Code.
- Switch agents in the middle of a thread. The new agent gets the conversation so far.
- Agents start when VS Code does, so the first message doesn't wait for a launch. check prewarm thingy
- A `vscode` MCP server gives agents diagnostics, open editors, selection, definitions, references, hover, and symbols.
- Optional support for the draft ACP v2 protocol through `shipwreck.acpV2`, off by default. Agents that only speak v1 keep using v1.
