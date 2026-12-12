# Legacy deletion list

0.2.0 removed the 0.1.x host, connection, pool, stores, IDE server, webview
protocol, plain-Node check scripts and preview harness. What is left, and why:

| Item | Replaced by | Why it stays |
|---|---|---|
| `activationEvents: ["onStartupFinished"]` | activation from views and commands | `shipwreck.noSecondarySidebar` is set during activation and decides which Shipwreck container shows. The secondary side bar needs VS Code 1.106; engines is `^1.95`. Activation only reads settings and the thread index: no process, no request. Drop it when engines reaches 1.106. |
| `InstallRecord.aliases` fallback in `AgentInstaller.record()` (`src/agents/agentInstaller.ts`): threads saved under a compatibility id such as `opencode-v2` still launch after the record moved to `opencode` | rewriting `ThreadBacking.agentId` to `LaunchSpec.agentId` when a thread resumes | Threads from 0.1.x still carry the old ids. Remove after one release. |
| `State.session` as `SessionMeta` in the webview, built by `sessionMeta()` / `authMethodInfo()` in `webview/model.ts` and read by the composer and model picker | the `session` slice (`SessionSlice`, `ConfigOption` groups) read directly | A presentation adapter only; the host sends 0.2.0 slices. Port the composer and model picker to `SessionSlice`, then delete the adapter and the `SessionMeta`, `ConfigOptionInfo` and `AuthMethodInfo` types in `src/types.ts`. |
| `@phosphor-icons/react` devDependency | none | `scripts/gen-notices.js` reads its MIT license for the icon notice. The webview inlines the icon paths. |

Scenarios of the deleted `scripts/lifecycle-check.js` that have no
public-boundary test in `test/host/session-flow.test.ts` yet: background turns
brought back, background approvals, resume falling back to `session/new`,
terminal auth, stale handles at the auth wall, transport death mid-prompt or
mid-flush, persistence failure rollback, handoff after a failed prompt, MCP
changes, change cards.
