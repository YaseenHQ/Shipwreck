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
| `src/acp/connection.ts` (`AgentConnection`, the generation-tracking connection, its `shipwreck.acpV2` read and the 30 s init race) | `createAgentLauncher` in `src/acp/launcher.ts` with `src/acp/negotiate.ts`, `v2/client.ts` and `v1/client.ts` | WP1 |
| `src/acp/v2/adapter.ts` (v2 to v1 translation and the writable-interception shim) and `src/acp/v2/init.ts` | `V2Client` on SDK `experimental/v2`; the SDK repeats `initialize` after the probe | WP1 |
| `src/acp/v2/project.ts` and `src/acp/v2/turns.ts` (v2 projected back to v1 entries and pending-until-idle turns) | `src/acp/v2/events.ts` (DomainEvents) and `state` events | WP1 |
| `src/acp/v2/negotiate.ts` | `src/acp/negotiate.ts` | WP1 |
| `src/acp/process.ts` (`spawnProcess`, `killProcessTree` after the root died) | `src/acp/agentProcess.ts` and `native/launch` (Job Object launcher) | WP1 |
| `src/acp/pool.ts` (`AgentPool` with the 60 s reap interval, `MAX_LIVE_AGENTS` 4) | `src/acp/agentPool.ts` (`retain`, per-entry idle timers, `maxLive` 2) | WP1 |
| `src/acp/terminalManager.ts` (VS Code terminals for v1, cwd-relative command lookup) | `src/acp/terminals/clientTerminals.ts` | WP1 |
| `scripts/mock-agent.js` (still used by `scripts/devhost-smoke.js`) | `test/fakes/fake-agent.mjs` | WP1 |
| README "`scripts/smoke-acp.js` runs the ACP handshake" paragraph (the script is deleted) | the bench's ACP launch section (`npm run bench`) | WP1 |
| `RegistryService` in `src/registry.ts`: a 0.1.x-shaped wrapper over `RegistryStore` that still revalidates at activation (at most every 12 h), because the 0.1.x controller has no picker-open hook | `RegistryStore` in `src/agents/registryStore.ts`, reached through `AgentService` (`src/agents/service.ts`), which never revalidates at activation | WP6 |
| `IconService` in `src/icons.ts` (inline SVG data URIs, every icon fetched when descriptors are built) | `IconStore` in `src/agents/iconStore.ts` and `AgentDescriptor.iconUri`; the sanitizer already lives in `src/agents/svg.ts` | WP6 |
| `Installer` in `src/installer.ts` (npx/uvx records run `npx.cmd`/`uvx.exe` on every launch, descriptors rebuilt per call). Its binary path already uses the 0.2.0 download/extract pipeline | `AgentInstaller`, `AgentCatalog` and `AgentService` in `src/agents/` | WP6 |
| `LaunchSpec`, `npxCommand`, `uvxCommand` and `commandExists` exports of `src/installer.ts` (`test/protocol/contract.test.ts` imports this `LaunchSpec`) | `LaunchSpec` in `src/protocol/agent.ts`; PATH lookup via `which` in `src/agents/util.ts` | WP6 |
| `which` in `src/agents/util.ts` duplicates `findOnPath` in `src/acp/process.ts` | one PATH lookup, kept wherever the 0.2.0 launcher settles | WP6 |
| 0.1.x cache files in globalStorage: `registry-cache.json` and `icons/<id>.svg` | `registry/{registry.json,meta.json}` and `icons/index.json` plus hashed icon files; delete the old files once | WP6 |
| `InstallRecord.aliases` fallback in `AgentInstaller.record()` (src/agents/agentInstaller.ts): threads saved under a compatibility id such as `opencode-v2` still launch after the record moved to `opencode`. The launched `LaunchSpec.agentId` is the canonical id, so a `ProfileCache` entry under the old id misses once | WP7 rewriting `ThreadBacking.agentId` to `LaunchSpec.agentId` when a thread resumes; after one release the fallback and the `aliases` field can go | WP6 |
| `src/sessionModel.ts` (`SessionModel`, `toConfigOptionInfo(s)`) | `Transcript` in `src/engine/transcript.ts`; config options live in `SessionSlice.configOptions` | WP2 |
| `src/agentModels.ts` (`ModelCatalog` over a Memento, `MODELS_FRESH_MS`) | `ModelCatalog` in `src/engine/models.ts`, over `ProfileCachePort`, no probes | WP2 |
| `src/promptAttachments.ts` and `src/attachments.ts` | `src/engine/prompt.ts` (same rules, on protocol `ContentBlock`s) | WP2 |
| Turn, queue and card logic in `src/chatProvider.ts`: `turnLock`/`promptInFlight`, `runningTurn` and background turns, `cancelTurn`, `requestPermission`/`createElicitation`/`resolvePermission`/`resolveElicitation`/`onElicitationComplete`, `pendingPermissions`/`pendingElicitations`, `needsApproval`, `stopReasonNotice` and the `connectToken` checks around sends | `SessionRegistry` (`src/engine/sessions.ts`), `TurnRunner` (`turns.ts`), `PromptQueue` (`queue.ts`), `InteractionBroker` (`interactions.ts`), `PermissionPolicy` (`policy.ts`) | WP2 |
| `buildHandoff`/`buildTranscript` over `ChatEntry` in `src/threads/handoff.ts` | `buildHandoffInput`/`buildTranscript`/`handoffPrelude` over `Entry` in `src/engine/handoffInput.ts` | WP2 |
| `scripts/configoptions-check.js` and `scripts/attachments-check.js` (they also drive `webview/configOptions.ts` and `ChatController`, so they stay until those are ported) | `test/engine/prompt.test.ts`, `test/engine/sessions.test.ts` for the engine side | WP2 |
| `src/ide/server.ts` (`IdeToolsServer`, `IDE_SERVER_NAME`) and `src/ide/tools.ts` (`IDE_TOOLS`, `runTool`, `resolvePath`), used by `chatProvider.ts` | `IdeServices` in `src/ide/services.ts`: `await ready()` once, then `mcpServersFor(caps, sessionId)` per session (`src/ide/protocol.ts`, `src/ide/server/{http,stdio}.ts`, `src/ide/tools/*`). `IDE_SERVER_NAME` moves to `src/ide/protocol.ts` | WP5 |
| `EditorContextTracker` and the `editorContext` / `fileContext` posts in `src/editorContext.ts` | `IdeServices.editorContext` (`EditorContextSource`: `setActive`, `onDidChange`, `capture`, plus `watch(uris)` and `fileContext(uri)` for attachment chips) | WP5 |
| `AcpCodeActionProvider` ("Fix with …" / "Explain with …") and `shipwreck.runCodeAction` in `src/editorIntegration.ts` | `FixWithAgentActions` + `shipwreck.fixWithAgent`, which fires `IdeServices.fixWithAgent` with a `FixRequest`; registered by `IdeServices.register()`. "Explain" has no 0.2.0 replacement unless the host keeps it | WP5 |
| `registerEditorIntegration`, `registerAddToChatCommands` and `createStatusBar` taking `ChatController` in `src/editorIntegration.ts` | the same features driven by the host facade; `terminalSelection()` and `todoCommentLines()` are already controller-free | WP5 |
| `scripts/ide-check.js` (legacy IDE server, bridge, file refs, client fs, changes) and `scripts/editor-context-check.js` | `test/ide/**`; the file-ref, client-fs and change parts belong with their packages' tests | WP5 |
| `src/chatProvider.ts` (`ChatController`, `ChatViewProvider`, `openChatPanel`, `webviewHtml`) and its construction in `src/extension.ts` | `src/host/controller.ts`, `viewHub.ts`, `director.ts`, `hostState.ts`, `html.ts`, plus panels and wiring in Phase C | WP7 |
| `connectToken` generation checks in `src/chatProvider.ts` | `Director` in `src/host/director.ts`: the newest context command wins, each with an AbortSignal | WP7 |
| The `ready` message, answered with a full snapshot broadcast to every view | `hello`, answered with one `init` to that view (`ViewHub`) | WP7 |
| `scripts/lifecycle-check.js`, `scripts/lifecycle-stdio-check.js` (private-field assertions). Delete only after every scenario they cover has a public-boundary case. Ported so far: select and connect, prompt and stream, duplicate sends, cancel, permissions, sign-in, failed sign-in and retry, a re-select while a session is opening, select with an immediate prompt, switch while busy, agent switch handoff, reopen with no agent call, agent exit then reopen with `session/resume`, restart. Not yet ported: background turns brought back, `switchWhileRunning: "ask"`, background approvals, resume falling back to `session/new`, terminal auth, stale handles at the auth wall, transport death mid-prompt or mid-flush, persistence failure rollback, handoff coverage after a failed prompt, pool and inactive-agent routing, prewarm, MCP changes, model probes, change cards | `test/host/session-flow.test.ts` at the public boundary, with `director.test.ts` and `viewHub.test.ts` | WP7 |
| `applyLegacy` and the 0.1.x actions of `FakeChatView` in `test/host/fakes/` | a fold over `HostMsg` and `ViewMsg` actions, so `session-flow.test.ts` runs unchanged against the new host | WP7 |
| `legacyMessage`, `seedTerminals` and the `ready` post in `webview/store.ts`; the 0.1.x half of `webview/model.ts` (`legacyEntry`, `localBlob`, `lineDiffStats`, `sessionMeta`, `authMethodInfo`) | the 0.2.0 `init` / `state.patch` / `tx.*` / `term.*` / `result` messages, which the store already handles | WP3 |
| `onPromptAck` in `webview/store.ts` and the composer's `sendPrompt` + `promptAccepted`/`promptRejected` flow | `request()` / `onResult()` with `result` by requestId | WP3 |
| `State.session` as `SessionMeta` (with `busy`, flattened `ConfigOptionInfo`) read by the composer and model picker | the `session` slice (`SessionSlice`, `ConfigOption` groups) and `sessionState` | WP3 |
| The `DiffView` text-pair renderer (`oldText`/`newText` diffs computed in the webview) | `PatchView` with patches from `blob.get` | WP3 |
| `@phosphor-icons/react` devDependency (icons are inlined in `webview/icons.tsx`; `scripts/gen-notices.js` still reads its license for `media/icons/`) | none; keep the MIT notice for the inlined paths | WP3 |
