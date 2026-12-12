import React, { useEffect, useMemo, useState } from "react";
import { post, useStore } from "../store";
import { AgentCard } from "./AgentCard";
import {
  IconChevronLeft,
  IconRefresh,
  IconSearch,
  IconX,
} from "../icons";

export function Catalog({ onClose }: { onClose: () => void }): React.JSX.Element {
  const { agents } = useStore("agents");
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<"all" | "installed">("all");
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    if (!refreshing) return;
    const timer = setTimeout(() => setRefreshing(false), 10000);
    const h = (e: Event) => {
      const d = (e as MessageEvent).data as { type?: string; slice?: string } | undefined;
      if (d?.type === "state.patch" && d.slice === "agents") setRefreshing(false);
    };
    window.addEventListener("message", h);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("message", h);
    };
  }, [refreshing]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return agents.filter(
      (a) =>
        (!q ||
          a.name.toLowerCase().includes(q) ||
          (a.description ?? "").toLowerCase().includes(q) ||
          a.id.toLowerCase().includes(q)) &&
        (tab === "all" || a.installed),
    );
  }, [agents, query, tab]);

  return (
    <div className="catalog">
      <div className="catalog-top">
        <div className="catalog-title">
          <button className="icon-btn ghost" onClick={onClose} title="Back to chat" aria-label="Back to chat">
            <IconChevronLeft size={14} />
          </button>
          <span>Agents</span>
          <span className="dim small">{filtered.length}</span>
          <button
            className="icon-btn ghost catalog-refresh"
            title="Refresh registry"
            aria-label="Refresh registry"
            onClick={() => {
              setRefreshing(true);
              post({ type: "refreshRegistry" });
            }}
          >
            <IconRefresh size={14} className={refreshing ? "acp-spin" : ""} />
          </button>
        </div>
        <div className="catalog-search">
          <IconSearch size={13} className="search-ic" />
          <input
            aria-label="Search agents"
            placeholder="Search agents…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoFocus
          />
          {query && (
            <button className="chip-x" onClick={() => setQuery("")} title="Clear" aria-label="Clear search">
              <IconX size={11} />
            </button>
          )}
        </div>
        <div className="catalog-tabs" role="group" aria-label="Filter agents">
          <button
            className={`catalog-tab ${tab === "all" ? "active" : ""}`}
            aria-pressed={tab === "all"}
            onClick={() => setTab("all")}
          >
            All
          </button>
          <button
            className={`catalog-tab ${tab === "installed" ? "active" : ""}`}
            aria-pressed={tab === "installed"}
            onClick={() => setTab("installed")}
          >
            Installed
          </button>
        </div>
      </div>

      <div className="catalog-grid">
        {filtered.map((a) => (
          <AgentCard key={a.id} agent={a} onSelect={onClose} />
        ))}
      </div>
      {!filtered.length &&
        (query.trim() ? (
          <div className="dim small pad center">
            No agents match “{query}”.{" "}
            <button className="link-btn" onClick={() => setQuery("")}>
              Clear search
            </button>
          </div>
        ) : tab === "installed" ? (
          <div className="dim small pad center">
            No installed agents yet.{" "}
            <button className="link-btn" onClick={() => setTab("all")}>
              Browse agents
            </button>
          </div>
        ) : (
          <div className="dim small pad center">No agents available.</div>
        ))}
    </div>
  );
}
