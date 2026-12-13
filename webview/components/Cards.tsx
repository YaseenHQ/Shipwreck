import React, { memo, useEffect, useMemo, useRef, useState } from "react";
import type {
  ElicitationPropertySchema,
  PermissionOption,
  SessionState,
} from "../../src/protocol/domain";
import type { EntryOf } from "../model";
import { post } from "../store";
import {
  IconCheck,
  IconInfo,
  IconKey,
  IconPlan,
  IconAgent,
  IconShieldCheck,
  IconSpinner,
  IconX,
} from "../icons";
import { Markdown } from "./Parts";
import { kindIcon, shortPath } from "./ToolCall";

/* ---------------- permission ---------------- */

function permButtonClass(kind: string): string {
  if (kind === "allow_once") return "btn primary small";
  if (kind.startsWith("reject")) return "btn ghost small";
  return "btn small";
}

/* Bidi controls and zero-width characters can make a command read as something else: show them. */
const HIDDEN = /[​-‏‪-‮⁠-⁤⁦-⁩﻿]/g;

export function revealHidden(s: string): string {
  return s.replace(
    HIDDEN,
    (c) => `<U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}>`,
  );
}

/** The option Enter picks: a one-time allow, then any allow. A stray Enter must not grant a standing rule. */
export function defaultAllow(
  options: readonly PermissionOption[],
): PermissionOption | undefined {
  return (
    options.find((o) => o.kind === "allow_once") ??
    options.find((o) => o.kind.startsWith("allow"))
  );
}

/** The option Esc picks: the first one-time reject, then any reject. */
export function defaultReject(
  options: readonly PermissionOption[],
): PermissionOption | undefined {
  return (
    options.find((o) => o.kind === "reject_once") ??
    options.find((o) => o.kind.startsWith("reject"))
  );
}

/* Cards already focused once; a card that scrolls back into view does not take focus again. */
const focused = new Set<string>();

/**
 * What a permission request is really for. Agents ride the permission prompt for
 * more than tool calls: leaving plan mode is a `switch_mode` request whose
 * description is the plan, and a multiple-choice question is a `think` request
 * with one option per answer.
 */
export function permissionPurpose(
  toolKind: string | undefined,
): "plan" | "question" | "tool" {
  return toolKind === "switch_mode"
    ? "plan"
    : toolKind === "think"
      ? "question"
      : "tool";
}

/** ACP v1 has no prompt description: a plan to approve travels as the tool input's `plan`. */
function planInput(
  subject: EntryOf<"permission">["subject"],
): string | undefined {
  const input =
    subject?.type === "tool_call" ? subject.patch.rawInput : undefined;
  const plan =
    typeof input === "object" && input !== null
      ? (input as { plan?: unknown }).plan
      : undefined;
  return typeof plan === "string" && plan.trim() ? plan : undefined;
}

const PURPOSE_HEAD = {
  plan: "Plan ready for review",
  question: "Question",
  tool: "Permission required",
} as const;

export const PermissionCard = memo(function PermissionCard({
  entry,
}: {
  entry: EntryOf<"permission">;
}): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const subject = entry.subject;
  const toolKind =
    subject?.type === "tool_call"
      ? (subject.patch.kind ?? undefined)
      : subject?.type === "command"
        ? "execute"
        : undefined;
  const path =
    subject?.type === "tool_call"
      ? subject.patch.locations?.[0]?.path
      : undefined;
  const command = subject?.type === "command" ? subject.command : undefined;
  const pending = !entry.outcome;
  const purpose = permissionPurpose(toolKind);

  useEffect(() => {
    if (!pending || focused.has(entry.key)) return;
    focused.add(entry.key);
    // Take focus only when nothing else is being typed into.
    const active = document.activeElement;
    if (active instanceof HTMLTextAreaElement && active.value) return;
    ref.current?.focus({ preventScroll: false });
  }, [pending, entry.key]);

  const answer = (optionId?: string) =>
    post({ type: "permissionResponse", entryId: entry.key, optionId });

  if (!pending) {
    const o = entry.outcome;
    const selected =
      o?.outcome === "selected"
        ? entry.options.find((x) => x.optionId === o.optionId)
        : undefined;
    const allowed = !!selected?.kind.startsWith("allow");
    return (
      <div className="row-head perm-resolved">
        <span className={`row-ic ${allowed ? "ok" : ""}`}>
          {allowed ? <IconCheck size={13} /> : <IconX size={13} />}
        </span>
        <span className="truncate">
          {selected && allowed
            ? selected.name
            : selected
              ? "Rejected"
              : "Dismissed"}
          <span className="perm-resolved-title"> · {entry.title}</span>
        </span>
      </div>
    );
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    // Keys typed into a button act on that button.
    if (e.target !== ref.current) return;
    if (e.key === "Enter") {
      // The card takes focus on arrival: a stray Enter must not approve a plan or pick an answer.
      const o = purpose === "tool" ? defaultAllow(entry.options) : undefined;
      if (!o) return;
      e.preventDefault();
      answer(o.optionId);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      answer(defaultReject(entry.options)?.optionId);
    }
  };

  const allow = purpose === "tool" ? defaultAllow(entry.options) : undefined;
  const description =
    entry.description &&
    !(purpose === "question" && entry.description.trim() === entry.title.trim())
      ? entry.description
      : purpose === "plan"
        ? planInput(subject)
        : undefined;
  return (
    <div
      ref={ref}
      className="panel permission pending"
      role="group"
      tabIndex={0}
      aria-label={`${PURPOSE_HEAD[purpose]}: ${entry.title}`}
      aria-keyshortcuts={allow ? "Enter Escape" : "Escape"}
      onKeyDown={onKeyDown}
    >
      <div className="panel-head">
        {purpose === "plan" ? (
          <IconPlan size={13} className="perm-ic" />
        ) : purpose === "question" ? (
          <IconInfo size={13} className="perm-ic" />
        ) : (
          <IconShieldCheck size={13} className="perm-ic" />
        )}
        <span>{PURPOSE_HEAD[purpose]}</span>
        <span className="row-fill" />
        <span className="perm-keys dim">
          {allow ? `Enter: ${allow.name} · ` : ""}Esc:{" "}
          {defaultReject(entry.options) ? "Reject" : "Dismiss"}
        </span>
      </div>
      <div className="perm-tool">
        <span className="perm-kind">{kindIcon(toolKind, 13)}</span>
        <span className="perm-title">{revealHidden(entry.title)}</span>
        {path && (
          <span className="perm-path mono truncate" title={path}>
            {shortPath(path)}
          </span>
        )}
      </div>
      {description &&
        (purpose === "plan" ? (
          <div className="perm-plan">
            <Markdown text={description} />
          </div>
        ) : (
          <div className="perm-description">{revealHidden(description)}</div>
        ))}
      {command && (
        <pre className="perm-command mono">{revealHidden(command)}</pre>
      )}
      <div className="panel-actions">
        {entry.options.map((o) => (
          <button
            key={o.optionId}
            className={permButtonClass(o.kind)}
            onClick={() => answer(o.optionId)}
          >
            {o.name}
          </button>
        ))}
      </div>
    </div>
  );
});

/* ---------------- elicitation ---------------- */

export const ElicitationCard = memo(function ElicitationCard({
  entry,
}: {
  entry: EntryOf<"elicitation">;
}): React.JSX.Element {
  const [values, setValues] = useState<Record<string, unknown>>({});
  const { host, web } = useMemo(() => {
    try {
      const u = new URL(entry.url ?? "");
      return {
        host: u.host,
        web: u.protocol === "https:" || u.protocol === "http:",
      };
    } catch {
      return { host: "", web: false };
    }
  }, [entry.url]);
  const pending = !entry.outcome;

  const respond = (action: "accept" | "decline" | "cancel") => {
    post({
      type: "elicitationResponse",
      entryId: entry.key,
      action,
      content:
        action === "accept" && entry.mode === "form"
          ? withDefaults(entry.schema?.properties, values)
          : undefined,
    });
  };

  const openUrl = () => {
    if (entry.url && web) {
      post({ type: "openExternal", url: entry.url });
      respond("accept");
    }
  };

  const outcome = entry.outcome;
  return (
    <div className={`panel elicitation ${outcome ?? "pending"}`}>
      <div className="panel-title">
        <IconKey size={14} className="elic-ic" />
        <span>{entry.message}</span>
      </div>

      {entry.mode === "url" && entry.url && (
        <div className="elic-url">
          <div className="elic-host mono">{host}</div>
          <div className="elic-full mono">{entry.url}</div>
        </div>
      )}

      {entry.mode === "form" && entry.schema?.properties && (
        <div className="elic-form">
          {Object.entries(entry.schema.properties).map(([key, prop]) => (
            <label key={key} className="elic-field">
              <span className="elic-label">
                {prop.title ?? key}
                {entry.schema?.required?.includes(key) ? " *" : ""}
              </span>
              {prop.description && (
                <span className="elic-desc">{prop.description}</span>
              )}
              <FormField
                propKey={key}
                prop={prop}
                value={values[key] ?? prop.default}
                onChange={(v) => setValues({ ...values, [key]: v })}
                disabled={!pending}
              />
            </label>
          ))}
        </div>
      )}

      {pending ? (
        <div className="panel-actions">
          {entry.mode === "url" ? (
            web && (
              <button className="btn primary small" onClick={openUrl}>
                Open in browser
              </button>
            )
          ) : (
            <button
              className="btn primary small"
              onClick={() => respond("accept")}
            >
              Submit
            </button>
          )}
          <button className="btn small" onClick={() => respond("decline")}>
            Decline
          </button>
          <button className="btn ghost small" onClick={() => respond("cancel")}>
            Cancel
          </button>
        </div>
      ) : (
        <div className="panel-outcome">
          {outcome === "accepted"
            ? "Submitted"
            : outcome === "declined"
              ? "Declined"
              : outcome === "completed"
                ? "Done"
                : "Cancelled"}
        </div>
      )}
    </div>
  );
});

/** What a submitted form carries: every field the user left alone keeps the default it showed. */
export function withDefaults(
  properties: Record<string, ElicitationPropertySchema> | undefined,
  values: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, prop] of Object.entries(properties ?? {})) {
    if (prop.default !== undefined && prop.default !== null)
      out[key] = prop.default;
  }
  return { ...out, ...values };
}

/** The choice an option's text stands for, keeping its type (a number choice goes back as a number). */
function pick(choices: readonly unknown[], text: string): unknown {
  if (text === "") return undefined;
  return choices.find((c) => String(c) === text) ?? text;
}

function FormField({
  propKey,
  prop,
  value,
  onChange,
  disabled,
}: {
  propKey: string;
  prop: ElicitationPropertySchema;
  value: unknown;
  onChange: (v: unknown) => void;
  disabled?: boolean;
}): React.JSX.Element {
  const choices = prop.enum ?? prop.oneOf?.map((o) => o.const);
  if (choices?.length) {
    const label = (v: unknown) =>
      prop.oneOf?.find((o) => o.const === v)?.title ?? String(v);
    return (
      <select
        value={String(value ?? "")}
        disabled={disabled}
        onChange={(e) => onChange(pick(choices, e.target.value))}
      >
        <option value="">—</option>
        {choices.map((v: unknown) => (
          <option key={String(v)} value={String(v)}>
            {label(v)}
          </option>
        ))}
      </select>
    );
  }
  switch (prop.type) {
    case "boolean":
      return (
        <input
          type="checkbox"
          checked={!!value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
        />
      );
    case "integer":
    case "number":
      return (
        <input
          type="number"
          value={value == null ? "" : Number(value)}
          disabled={disabled}
          onChange={(e) =>
            onChange(e.target.value === "" ? undefined : Number(e.target.value))
          }
        />
      );
    case "array": {
      const titled = prop.items?.anyOf ?? prop.items?.oneOf;
      const many = prop.items?.enum?.length
        ? prop.items.enum.map((v) => ({ const: v, title: undefined }))
        : titled;
      if (many?.length) {
        const selected = Array.isArray(value) ? value.map(String) : [];
        return (
          <select
            multiple
            disabled={disabled}
            value={selected}
            onChange={(e) =>
              onChange(
                [...e.target.selectedOptions].map((o) =>
                  pick(
                    many.map((c) => c.const),
                    o.value,
                  ),
                ),
              )
            }
          >
            {many.map((c) => (
              <option key={String(c.const)} value={String(c.const)}>
                {c.title ?? String(c.const)}
              </option>
            ))}
          </select>
        );
      }
      return (
        <input
          type="text"
          value={Array.isArray(value) ? value.join(", ") : String(value ?? "")}
          disabled={disabled}
          placeholder="comma separated"
          onChange={(e) =>
            onChange(
              e.target.value
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean),
            )
          }
        />
      );
    }
    default:
      return (
        <input
          type="text"
          value={value == null ? "" : String(value)}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          name={propKey}
        />
      );
  }
}

/* ---------------- plan ---------------- */

function PlanMark({ status }: { status?: string }): React.JSX.Element {
  if (status === "completed") {
    return (
      <span className="plan-mark done" aria-label="Done">
        <IconCheck size={9} />
      </span>
    );
  }
  if (status === "in_progress")
    return <span className="plan-mark active" aria-label="In progress" />;
  return <span className="plan-mark" aria-label="Pending" />;
}

export const PlanCard = memo(function PlanCard({
  entry,
}: {
  entry: EntryOf<"plan">;
}): React.JSX.Element {
  const body = entry.body;
  if (body.type === "markdown") {
    return (
      <div className="plan">
        <div className="row-head plan-head">
          <span className="row-ic">
            <IconPlan size={14} />
          </span>
          <span className="plan-title">Plan</span>
        </div>
        <div className="row-body plan-md">
          <Markdown text={body.markdown} />
        </div>
      </div>
    );
  }
  const items = body.items;
  const done = items.filter((e) => e.status === "completed").length;
  return (
    <div className="plan">
      <div className="row-head plan-head">
        <span className="row-ic">
          <IconPlan size={14} />
        </span>
        <span className="plan-title">Plan</span>
        <span className="plan-count">
          {done} of {items.length} done
        </span>
      </div>
      <ul className="row-body plan-list">
        {items.map((item, i) => (
          <li
            key={i}
            className={`plan-item ${item.status} prio-${item.priority}`}
          >
            <PlanMark status={item.status} />
            <span className="plan-text">
              <Markdown text={item.content} />
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
});

/* ---------------- subagents ---------------- */

const STATE_LABEL: Record<SessionState, string> = {
  idle: "Done",
  running: "Working",
  requires_action: "Needs input",
  unknown: "Working",
};

/** One roster card per child session, updated in place. */
export const SubagentCard = memo(function SubagentCard({
  entry,
}: {
  entry: EntryOf<"subagent">;
}): React.JSX.Element {
  const working = entry.state === "running" || entry.state === "unknown";
  const failed =
    entry.state === "idle" &&
    (entry.stopReason === "error" || entry.stopReason === "refusal");
  const label = failed
    ? "Failed"
    : entry.state === "idle" && entry.stopReason === "cancelled"
      ? "Cancelled"
      : STATE_LABEL[entry.state];
  return (
    <div
      className={`subagent state-${entry.state}${failed ? " failed" : ""}`}
      role="group"
      aria-label={`Subagent: ${entry.title ?? "untitled"}`}
    >
      <span className="row-ic">
        <IconAgent size={14} />
      </span>
      <span className="subagent-text">
        <span className="subagent-title">{entry.title || "Subagent"}</span>
        {entry.description && (
          <span className="subagent-desc dim">{entry.description}</span>
        )}
      </span>
      <span className="row-fill" />
      <span
        className={`subagent-state${entry.state === "requires_action" ? " warn" : ""}`}
      >
        {working && <IconSpinner size={11} />}
        {label}
      </span>
    </div>
  );
});
