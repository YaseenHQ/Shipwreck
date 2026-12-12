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
| `shipwreck.codeLens.todo` setting (no longer read since WP5; only the manifest entry is left) | `shipwreck.todoCodeLens` (default off) | WP0 |
| `"when": "false"` Command Palette entries for the commands declared in 0.2.0 | the commands' registrations | WP0 |
| Webview bundle `format: "iife"` in `esbuild.js` | `format: "esm"` with `splitting: true`, together with `type="module"` on the script tag and the CSP in `src/host/html.ts`, and the preview harness | WP0 |
| `src/ide/server.ts` (`IdeToolsServer`, `IDE_SERVER_NAME`) and `src/ide/tools.ts` (`IDE_TOOLS`, `runTool`, `resolvePath`), used by `chatProvider.ts` | `IdeServices` in `src/ide/services.ts`: `await ready()` once, then `mcpServersFor(caps, sessionId)` per session (`src/ide/protocol.ts`, `src/ide/server/{http,stdio}.ts`, `src/ide/tools/*`). `IDE_SERVER_NAME` moves to `src/ide/protocol.ts` | WP5 |
| `EditorContextTracker` and the `editorContext` / `fileContext` posts in `src/editorContext.ts` | `IdeServices.editorContext` (`EditorContextSource`: `setActive`, `onDidChange`, `capture`, plus `watch(uris)` and `fileContext(uri)` for attachment chips) | WP5 |
| `AcpCodeActionProvider` ("Fix with …" / "Explain with …") and `shipwreck.runCodeAction` in `src/editorIntegration.ts` | `FixWithAgentActions` + `shipwreck.fixWithAgent`, which fires `IdeServices.fixWithAgent` with a `FixRequest`; registered by `IdeServices.register()`. "Explain" has no 0.2.0 replacement unless the host keeps it | WP5 |
| `registerEditorIntegration`, `registerAddToChatCommands` and `createStatusBar` taking `ChatController` in `src/editorIntegration.ts` | the same features driven by the host facade; `terminalSelection()` and `todoCommentLines()` are already controller-free | WP5 |
| `scripts/ide-check.js` (legacy IDE server, bridge, file refs, client fs, changes) and `scripts/editor-context-check.js` | `test/ide/**`; the file-ref, client-fs and change parts belong with their packages' tests | WP5 |
