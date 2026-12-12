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
| `src/sessionModel.ts` (`SessionModel`, `toConfigOptionInfo(s)`) | `Transcript` in `src/engine/transcript.ts`; config options live in `SessionSlice.configOptions` | WP2 |
| `src/agentModels.ts` (`ModelCatalog` over a Memento, `MODELS_FRESH_MS`) | `ModelCatalog` in `src/engine/models.ts`, over `ProfileCachePort`, no probes | WP2 |
| `src/promptAttachments.ts` and `src/attachments.ts` | `src/engine/prompt.ts` (same rules, on protocol `ContentBlock`s) | WP2 |
| Turn, queue and card logic in `src/chatProvider.ts`: `turnLock`/`promptInFlight`, `runningTurn` and background turns, `cancelTurn`, `requestPermission`/`createElicitation`/`resolvePermission`/`resolveElicitation`/`onElicitationComplete`, `pendingPermissions`/`pendingElicitations`, `needsApproval`, `stopReasonNotice` and the `connectToken` checks around sends | `SessionRegistry` (`src/engine/sessions.ts`), `TurnRunner` (`turns.ts`), `PromptQueue` (`queue.ts`), `InteractionBroker` (`interactions.ts`), `PermissionPolicy` (`policy.ts`) | WP2 |
| `buildHandoff`/`buildTranscript` over `ChatEntry` in `src/threads/handoff.ts` | `buildHandoffInput`/`buildTranscript`/`handoffPrelude` over `Entry` in `src/engine/handoffInput.ts` | WP2 |
| `scripts/configoptions-check.js` and `scripts/attachments-check.js` (they also drive `webview/configOptions.ts` and `ChatController`, so they stay until those are ported) | `test/engine/prompt.test.ts`, `test/engine/sessions.test.ts` for the engine side | WP2 |
