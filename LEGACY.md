# Legacy deletion list

Code and manifest entries that stay only so every merge keeps 0.1.2 behaviour.
The integration package deletes them in Phase C. Each package appends what it
replaces; nothing here is removed before its replacement is wired.

| Item | Replaced by | Added by |
|---|---|---|
| `HostMessage` / `WebviewMessage` in `src/types.ts` (the 0.1.x webview protocol) | `HostMsg` / `ViewMsg` in `src/protocol/view.ts` | WP0 |
| `AgentDescriptor.iconSvg` / `iconMono` | `AgentDescriptor.iconUri` | WP0 |
| `scripts/vscode-shim.js` | `test/vscode-fake.ts` | WP0 |
| `scripts/*-check.js` run by `scripts/legacy-tests.js` | tests under `test/` | WP0 |
| `activationEvents: ["onStartupFinished"]` and the `shipwreck.prewarm` description ("when VS Code starts") | activation from views and commands, prewarm on first view open. Kept because `shipwreck.noSecondarySidebar` is set during activation and decides which Shipwreck container is visible | WP0 |
| `shipwreck.acpV2` setting (still read by `src/acp/connection.ts`) | v2 negotiated by default | WP0 |
| `shipwreck.codeLens.todo` setting (still read by `src/editorIntegration.ts`) | `shipwreck.todoCodeLens` (default off) | WP0 |
| `"when": "false"` Command Palette entries for the commands declared in 0.2.0 | the commands' registrations | WP0 |
| Webview bundle `format: "iife"` in `esbuild.js` | `format: "esm"` with `splitting: true`, together with `type="module"` on the script tag and the CSP in `src/host/html.ts`, and the preview harness | WP0 |
| `src/chatProvider.ts` (`ChatController`, `ChatViewProvider`, `openChatPanel`, `webviewHtml`) and its construction in `src/extension.ts` | `src/host/controller.ts`, `viewHub.ts`, `director.ts`, `hostState.ts`, `html.ts`, plus panels and wiring in Phase C | WP7 |
| `connectToken` generation checks in `src/chatProvider.ts` | `Director` in `src/host/director.ts`: the newest context command wins, each with an AbortSignal | WP7 |
| The `ready` message, answered with a full snapshot broadcast to every view | `hello`, answered with one `init` to that view (`ViewHub`) | WP7 |
| `scripts/lifecycle-check.js`, `scripts/lifecycle-stdio-check.js` (private-field assertions). Delete only after every scenario they cover has a public-boundary case. Ported so far: select and connect, prompt and stream, duplicate sends, cancel, permissions, sign-in, failed sign-in and retry, a re-select while a session is opening, select with an immediate prompt, switch while busy, agent switch handoff, reopen with no agent call, agent exit then reopen with `session/resume`, restart. Not yet ported: background turns brought back, `switchWhileRunning: "ask"`, background approvals, resume falling back to `session/new`, terminal auth, stale handles at the auth wall, transport death mid-prompt or mid-flush, persistence failure rollback, handoff coverage after a failed prompt, pool and inactive-agent routing, prewarm, MCP changes, model probes, change cards | `test/host/session-flow.test.ts` at the public boundary, with `director.test.ts` and `viewHub.test.ts` | WP7 |
| `applyLegacy` and the 0.1.x actions of `FakeChatView` in `test/host/fakes/` | a fold over `HostMsg` and `ViewMsg` actions, so `session-flow.test.ts` runs unchanged against the new host | WP7 |
