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
| `RegistryService` in `src/registry.ts`: a 0.1.x-shaped wrapper over `RegistryStore` that still revalidates at activation (at most every 12 h), because the 0.1.x controller has no picker-open hook | `RegistryStore` in `src/agents/registryStore.ts`, reached through `AgentService` (`src/agents/service.ts`), which never revalidates at activation | WP6 |
| `IconService` in `src/icons.ts` (inline SVG data URIs, every icon fetched when descriptors are built) | `IconStore` in `src/agents/iconStore.ts` and `AgentDescriptor.iconUri`; the sanitizer already lives in `src/agents/svg.ts` | WP6 |
| `Installer` in `src/installer.ts` (npx/uvx records run `npx.cmd`/`uvx.exe` on every launch, descriptors rebuilt per call). Its binary path already uses the 0.2.0 download/extract pipeline | `AgentInstaller`, `AgentCatalog` and `AgentService` in `src/agents/` | WP6 |
| `LaunchSpec`, `npxCommand`, `uvxCommand` and `commandExists` exports of `src/installer.ts` (`test/protocol/contract.test.ts` imports this `LaunchSpec`) | `LaunchSpec` in `src/protocol/agent.ts`; PATH lookup via `which` in `src/agents/util.ts` | WP6 |
| `which` in `src/agents/util.ts` duplicates `findOnPath` in `src/acp/process.ts` | one PATH lookup, kept wherever the 0.2.0 launcher settles | WP6 |
| 0.1.x cache files in globalStorage: `registry-cache.json` and `icons/<id>.svg` | `registry/{registry.json,meta.json}` and `icons/index.json` plus hashed icon files; delete the old files once | WP6 |
| `InstallRecord.aliases` fallback in `AgentInstaller.record()` (src/agents/agentInstaller.ts): threads saved under a compatibility id such as `opencode-v2` still launch after the record moved to `opencode`. The launched `LaunchSpec.agentId` is the canonical id, so a `ProfileCache` entry under the old id misses once | WP7 rewriting `ThreadBacking.agentId` to `LaunchSpec.agentId` when a thread resumes; after one release the fallback and the `aliases` field can go | WP6 |
