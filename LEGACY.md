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
| `legacyMessage`, `seedTerminals` and the `ready` post in `webview/store.ts`; the 0.1.x half of `webview/model.ts` (`legacyEntry`, `localBlob`, `lineDiffStats`, `sessionMeta`, `authMethodInfo`) | the 0.2.0 `init` / `state.patch` / `tx.*` / `term.*` / `result` messages, which the store already handles | WP3 |
| `onPromptAck` in `webview/store.ts` and the composer's `sendPrompt` + `promptAccepted`/`promptRejected` flow | `request()` / `onResult()` with `result` by requestId | WP3 |
| `State.session` as `SessionMeta` (with `busy`, flattened `ConfigOptionInfo`) read by the composer and model picker | the `session` slice (`SessionSlice`, `ConfigOption` groups) and `sessionState` | WP3 |
| The `DiffView` text-pair renderer (`oldText`/`newText` diffs computed in the webview) | `PatchView` with patches from `blob.get` | WP3 |
| `@phosphor-icons/react` devDependency (icons are inlined in `webview/icons.tsx`; `scripts/gen-notices.js` still reads its license for `media/icons/`) | none; keep the MIT notice for the inlined paths | WP3 |
