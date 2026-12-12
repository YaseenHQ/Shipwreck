import React, { Suspense, lazy, useCallback, useEffect, useState } from "react";
import { onUiAction, post, useEntryKeys, useStore } from "./store";
import { Composer } from "./components/Composer";
import { EditsBar } from "./components/EditsBar";
import { MessageList } from "./components/MessageList";
import {
  BackgroundTray,
  ConnBanner,
  EmptySession,
  EmptyState,
  LiveRegion,
  Notices,
  QueueBar,
  RecentThreads,
  WorkingIndicator,
} from "./components/Shell";

/* Views opened on demand load on demand. */
const Catalog = lazy(() => import("./components/Catalog.js").then((m) => ({ default: m.Catalog })));
const Threads = lazy(() => import("./components/Threads.js").then((m) => ({ default: m.Threads })));

type View = "chat" | "catalog" | "threads";

/** What fills the chat before the first entry. Reads only the fields that decide it. */
function ChatHeader({ onBrowse, onThreads }: { onBrowse: () => void; onThreads: () => void }): React.JSX.Element {
  const { ready, activeAgentId } = useStore("ready", "activeAgentId");
  const { keys } = useEntryKeys();
  return (
    <>
      <ConnBanner />
      {ready && keys.length === 0 && <RecentThreads onAll={onThreads} />}
      {!ready ? (
        <div className="loading">Loading…</div>
      ) : !activeAgentId ? (
        <EmptyState onBrowse={onBrowse} />
      ) : keys.length === 0 ? (
        <EmptySession />
      ) : null}
    </>
  );
}

export default function App(): React.JSX.Element {
  const [view, setView] = useState<View>("chat");

  const openCatalog = useCallback(() => setView("catalog"), []);
  const openThreads = useCallback(() => setView("threads"), []);
  const closeView = useCallback(() => setView("chat"), []);
  const openFolderThreads = useCallback(() => {
    post({ type: "setThreadsScope", scope: "workspace" });
    setView("threads");
  }, []);

  useEffect(
    () =>
      onUiAction((action) => {
        if (action === "openCatalog") setView("catalog");
        else if (action === "openHistory") setView("threads");
        else if (action === "closeView") setView("chat");
      }),
    [],
  );

  useEffect(() => post({ type: "route", view }), [view]);

  useEffect(() => {
    if (view === "chat") return;
    const h = (e: KeyboardEvent) => {
      if (e.key === "Escape") setView("chat");
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [view]);

  return (
    <div className="app">
      <LiveRegion />
      {view !== "chat" ? (
        <Suspense fallback={<div className="loading">Loading…</div>}>
          {view === "catalog" ? <Catalog onClose={closeView} /> : <Threads onClose={closeView} />}
        </Suspense>
      ) : (
        <>
          <MessageList header={<ChatHeader onBrowse={openCatalog} onThreads={openThreads} />} footer={<WorkingIndicator />} />
          <Notices />
          <BackgroundTray />
          <EditsBar />
          <QueueBar />
          <Composer onBrowse={openCatalog} onHistory={openThreads} onThreads={openFolderThreads} />
        </>
      )}
    </div>
  );
}
