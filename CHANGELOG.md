# Changelog

## 0.2.0

A rewrite of how Shipwreck runs agents and draws the chat. Most of it you feel rather than see: less waiting, fewer stray processes, and a chat that keeps up with long replies.

**Agents start and stop on their own**

- Nothing starts when VS Code starts. The picked agent starts when you click into the message box, or when you send with `shipwreck.prewarm` off. Shipwreck no longer opens test sessions with your other agents to read their models.
- An agent with nothing to do stops after 10 idle minutes, or after 2 when none of its chats is on screen. Change this with `shipwreck.agents.idleShutdownMinutes`; `0` keeps agents running until you close the window. An agent that is working, waiting for you, or running a command is never stopped.
- Closing the window stops every agent within about a second. On Windows each agent and everything it starts runs in one job, so no agent processes are left behind, even if VS Code crashes.
- On Linux and macOS, closing the window also ends the processes an agent started, even when the agent itself is slow to exit.
- **Stop All Agents** stops them by hand.
- The code that talks to agents loads when the first agent starts, so loading Shipwreck when VS Code starts takes about a third as long.

**Several chats at once**

- **New Chat in Editor Tab** opens a chat in its own editor tab. Each tab runs its own turn, so two agents can work side by side.
- Chats you can't see no longer get the whole thread list again after every message; they catch up once when shown, and the agent catalog is read when the chat first opens rather than at startup.
- The threads list (the history button) marks each chat that is working, needs your input, or finished while you were away, and puts the ones waiting for you first. Each row can open the chat in an editor tab, pin, rename, archive, or delete it. The Shipwreck icon shows how many chats need your input.
- A stopped turn says so in the chat, and an agent that reuses a message id in a later turn no longer adds its reply to an earlier one.
- A notification tells you when a chat you can't see needs input or has finished (`shipwreck.notifications`).
- A message you send while the agent is working waits in a queue and goes out when the turn ends. 0.1.x refused it.
- When an agent asks for permission, `Ctrl+Alt+Y` approves and `Ctrl+Alt+N` rejects.

**Agents and the catalog**

- ACP v2 is used with every agent that offers it, and v1 with the rest. The `shipwreck.acpV2` setting is gone.
- Installed `npx` and `uvx` agents start directly instead of through `npx` or `uvx` on every launch, so they start faster.
- The catalog is fetched when you open Shipwreck, not at startup, and icons load from disk instead of riding along with every update. Installed agents show an update badge; turn on `shipwreck.agents.autoUpdate` to update them when the picker opens.
- **Sign Out of Agent** clears an agent's sign-in.
- Signing in again after signing out reconnects the open chat, an agent that reports it was signed out asks you to sign in again, and an agent is never stopped for being idle while you finish signing in. Messages waiting in the queue when an agent stops unexpectedly stay there and go out after **Restart**.

**Chat and edits**

- Long replies stream without lag: the chat draws only the messages near the screen, and code highlighting runs in small slices between frames.
- A streaming reply redraws only the message it grows, with one update per frame instead of about three, and the threads list opens faster with many chats.
- The model picker, diffs, and heavier cards load the first time you use them, so the chat opens faster.
- Code highlighting loads only the languages a chat shows, so reopening a chat with code downloads about 100 KB less script and spends about 10% less time running it.
- Changes tracking covers edits made through the editor, the agent, and terminal commands. Undo works per file or per turn, and Redo puts back what Undo restored.
- When an agent stops unexpectedly, the notice in the chat has a **Restart** button that starts it again and picks up the same session.
- Threads are stored in a journal that only appends, so a crash can't lose earlier messages. Threads from 0.1.x are moved over the first time you open them.
- `shipwreck.permissions.allowedCommands` lets agents run commands you trust, such as `npm test`, without asking.
- Questions and plan approvals an agent asks through a permission request no longer leave a spinning tool card beside them, a plan to approve shows its text over ACP v1 too, and agent forms send the defaults they show and offer multi-select choices as a list.
- The `vscode` MCP server reaches agents over HTTP or stdio (`shipwreck.ide.mcpTransport`).
- Tracking file changes in a big folder starts much faster: Shipwreck asks Git which files are unchanged instead of reading every file. On a 50,000-file repository the first start went from 5.5 seconds to 0.5 seconds.
- When two chats edit the same file in overlapping turns, Undo leaves that file alone and says so, instead of undoing the other chat's edits too. After a branch switch or an install, the rescan now runs in the background once the burst of file events stops, not on your next send.

**Troubleshooting**

- **Show Log** opens Shipwreck's log, and `shipwreck.trace` records ACP traffic in the ACP log. **Save ACP Trace…** writes that traffic to a file you can attach to a bug report.
- **Export Chat as Markdown** saves the open chat.

**Other changes**

- "Implement with <agent>" above TODO comments is now `shipwreck.todoCodeLens`, off by default. `shipwreck.codeLens.todo` is gone.
- Shipwreck needs VS Code 1.95 or later.
- Long sessions use less memory: closing an empty chat tab ends its agent session, finished chats close their files, and restarting an agent no longer keeps the old one in memory. Restarting an agent 50 times now leaves about 1 MB behind instead of 2.5 MB.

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
