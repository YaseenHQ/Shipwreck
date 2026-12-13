import type {
  AgentCaps,
  AgentClient,
  AgentExit,
  BlobRef,
  ChangeTrackerPort,
  ChangedFile,
  ConfigOption,
  ContentBlock,
  Disposable,
  DomainEvent,
  Entry,
  EntryKey,
  EntryPage,
  ProtocolVersion,
  QueueItem,
  SessionSetup,
  SessionState,
  ThreadStorePort,
  TxOp,
} from "../../src/protocol";
import type { ThreadMeta } from "../../src/types";
import { applyTxOps } from "../../src/engine/transcript";
import { SessionRegistry, type EngineDeps, type EngineEvent } from "../../src/engine/sessions";
import { FakeClock } from "../helpers/fakeClock";

export const baseCaps: AgentCaps = {
  image: true,
  audio: false,
  embeddedContext: false,
  mcpStdio: true,
  mcpHttp: false,
  additionalDirectories: false,
  delete: false,
  title: false,
  authStatus: false,
  list: true,
  resume: true,
};

/** A promise with its settle functions, for answers the test hands out by hand. */
export function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets pending promise callbacks run. */
export const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

interface PromptCall {
  sessionId: string;
  blocks: ContentBlock[];
  idempotencyKey: string;
  answer: ReturnType<typeof deferred<{ messageId: string }>>;
}

/** An AgentClient whose answers the test controls. Prompts stay pending until answered. */
export class FakeClient implements AgentClient {
  readonly agentInfo = { name: "fake" };
  readonly authMethods = [];
  readonly prompts: PromptCall[] = [];
  readonly cancels: string[] = [];
  readonly closed: string[] = [];
  readonly cancelledTools: string[] = [];
  /** Answer prompts at once with this messageId prefix, unless unset. */
  autoInsert: string | undefined = "m";
  setup: Partial<SessionSetup> = {};
  private nextSession = 0;
  private readonly events = new Set<(e: DomainEvent) => void>();
  private readonly exits = new Set<(e: AgentExit) => void>();

  constructor(
    readonly protocol: ProtocolVersion = 2,
    readonly caps: AgentCaps = { ...baseCaps },
  ) {}

  emit(e: DomainEvent): void {
    for (const cb of this.events) cb(e);
  }

  exit(x: Partial<AgentExit> = {}): void {
    for (const cb of this.exits) cb({ code: 1, signal: null, requested: false, ...x });
  }

  onEvent(cb: (e: DomainEvent) => void): Disposable {
    this.events.add(cb);
    return { dispose: () => void this.events.delete(cb) };
  }
  onAuthStatus(): Disposable {
    return { dispose() {} };
  }
  onExit(cb: (e: AgentExit) => void): Disposable {
    this.exits.add(cb);
    return { dispose: () => void this.exits.delete(cb) };
  }
  onTrace(): Disposable {
    return { dispose() {} };
  }
  setTrace(): void {}

  newSession(): Promise<SessionSetup> {
    return Promise.resolve({ sessionId: `s${++this.nextSession}`, configOptions: [], commands: [], state: "idle", ...this.setup });
  }
  resume(p: { sessionId: string }): Promise<SessionSetup> {
    return Promise.resolve({ configOptions: [], commands: [], state: "idle", ...this.setup, sessionId: p.sessionId });
  }
  async *list() {}
  close(sessionId: string): Promise<void> {
    this.closed.push(sessionId);
    return Promise.resolve();
  }
  prompt(sessionId: string, blocks: ContentBlock[], o: { idempotencyKey: string }): Promise<{ messageId: string }> {
    const answer = deferred<{ messageId: string }>();
    this.prompts.push({ sessionId, blocks, idempotencyKey: o.idempotencyKey, answer });
    if (this.autoInsert !== undefined) answer.resolve({ messageId: `${this.autoInsert}${this.prompts.length}` });
    return answer.promise;
  }
  cancel(sessionId: string): void {
    this.cancels.push(sessionId);
  }
  cancelTool(_sessionId: string, toolCallId: string): Promise<void> {
    this.cancelledTools.push(toolCallId);
    return Promise.resolve();
  }
  setConfigOption(_s: string, configId: string, value: string | boolean): Promise<ConfigOption[]> {
    return Promise.resolve([
      { configId, name: configId, category: "model", type: "select", currentValue: String(value), options: [{ value: String(value), name: String(value) }] },
    ]);
  }
  login(): Promise<void> {
    return Promise.resolve();
  }
  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

/** In-memory ThreadStorePort that applies journaled ops, so tests can reopen a thread. */
export class MemoryStore implements ThreadStorePort {
  readonly entries = new Map<string, Entry[]>();
  readonly queues = new Map<string, QueueItem[]>();
  append(threadId: string, ops: readonly TxOp[]): void {
    this.entries.set(threadId, applyTxOps(this.entries.get(threadId) ?? [], ops));
  }
  loadTail(threadId: string, n: number): Promise<EntryPage> {
    const all = this.entries.get(threadId) ?? [];
    return Promise.resolve({ entries: all.slice(-n), hasMore: all.length > n });
  }
  loadPage(): Promise<EntryPage> {
    return Promise.resolve({ entries: [], hasMore: false });
  }
  listMeta(): ThreadMeta[] {
    return [];
  }
  getMeta(): ThreadMeta | undefined {
    return undefined;
  }
  putMeta(): void {}
  updateMeta(): void {}
  deleteThread(): Promise<void> {
    return Promise.resolve();
  }
  saveQueue(threadId: string, items: QueueItem[]): void {
    this.queues.set(threadId, items);
  }
  loadQueue(threadId: string): Promise<QueueItem[]> {
    return Promise.resolve(this.queues.get(threadId) ?? []);
  }
  putBlob(): Promise<BlobRef> {
    return Promise.resolve({ id: "0", bytes: 0 });
  }
  getBlob(): Promise<Uint8Array | undefined> {
    return Promise.resolve(undefined);
  }
  flush(): Promise<void> {
    return Promise.resolve();
  }
}

/** ChangeTrackerPort that records the order of calls; `begin` waits for `openFence()`. */
export class FakeChanges implements ChangeTrackerPort {
  readonly calls: string[] = [];
  files: ChangedFile[] = [];
  private gate = deferred<void>();
  private turns = 0;
  constructor(open = true) {
    if (open) this.gate.resolve();
  }
  openFence(): void {
    this.gate.resolve();
  }
  async begin(sessionId: string): Promise<{ turnId: string }> {
    this.calls.push(`begin ${sessionId}`);
    await this.gate.promise;
    this.calls.push("fenced");
    return { turnId: `turn${++this.turns}` };
  }
  /** Each touch call as `sessionId: path, path`. */
  readonly touched: string[] = [];
  touch(sessionId: string, paths: string[], readOnly?: boolean): void {
    this.touched.push(`${sessionId}: ${paths.join(", ")}${readOnly ? " (read)" : ""}`);
  }
  beforeWrite(): Promise<void> {
    return Promise.resolve();
  }
  ingestDiff(): Promise<{ patchRef?: BlobRef; stats: { add: number; del: number } }> {
    return Promise.resolve({ patchRef: { id: "blob", bytes: 3 }, stats: { add: 7, del: 1 } });
  }
  finish(_s: string, turnId: string): Promise<ChangedFile[]> {
    this.calls.push(`finish ${turnId}`);
    return Promise.resolve(this.files);
  }
  review(): Promise<void> {
    return Promise.resolve();
  }
  revert(): Promise<{ status: "done"; reverted: string[]; failed: [] }> {
    return Promise.resolve({ status: "done", reverted: [], failed: [] });
  }
  keep(): Promise<void> {
    return Promise.resolve();
  }
}

export const kindsOf = (entries: readonly Entry[]): string[] => entries.map((e) => e.kind);
export const byKey = (entries: readonly Entry[], key: EntryKey): Entry | undefined => entries.find((e) => e.key === key);

/** A registry with one open thread "T" bound to a fresh FakeClient session. */
export async function harness(over: Partial<EngineDeps> = {}, client = new FakeClient()) {
  const store = new MemoryStore();
  const clock = new FakeClock();
  let n = 0;
  const reg = new SessionRegistry({
    clock,
    store,
    settings: () => ({ autoApprove: "never", allowedCommands: [] }),
    newId: () => `id${++n}`,
    ...over,
  });
  const events: EngineEvent[] = [];
  reg.onEvent((e) => events.push(e));
  await reg.open("T");
  const { sessionId } = await reg.start("T", client, { agentId: "a", cwd: "/w", mcpServers: [] });
  return {
    reg,
    client,
    store,
    clock,
    events,
    sessionId,
    entries: () => store.entries.get("T") ?? [],
    slice: () => reg.get("T")!.slice(),
    state: (state: SessionState, extra: Partial<Extract<DomainEvent, { t: "state" }>> = {}) =>
      client.emit({ t: "state", sessionId, state, ...extra }),
  };
}
