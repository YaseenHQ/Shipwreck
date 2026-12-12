/**
 * PermissionPolicy: answers permission requests without asking, when the
 * user said so.
 *
 * Sources, checked in order:
 * 1. the global `shipwreck.autoApprovePermissions` setting;
 * 2. "allow all" for one session (and its subagents);
 * 3. `shipwreck.permissions.allowedCommands`, command prefixes matched word
 *    by word. A chained command (`&&`, `||`, `;`, `|`, `&`, newlines,
 *    `$(…)`, backticks) is allowed only when every segment matches.
 *    Anything the splitter cannot read with certainty (unbalanced quotes,
 *    redirections, process substitution, invisible characters) is asked.
 *    The splitter reads bash quoting, and the command may run under
 *    cmd.exe or PowerShell, which quote and escape differently. So any
 *    text bash would read as quoted or escaped must not contain a character
 *    another shell treats as a separator, and cmd's `^` and `%` are asked.
 */

import type { PermissionAnswer, PermissionAsk, PermissionOption } from "../protocol";

export type AutoApprove = "never" | "allowOnce" | "always";

export interface PolicySettings {
  autoApprove: AutoApprove;
  allowedCommands: readonly string[];
}

/* ================= invisible characters ================= */

/** Bidi controls, zero-width characters, soft hyphen and BOM: text that renders differently from what runs. */
const INVISIBLE = /[­؜᠎​-‏‪-‮⁠-⁤⁦-⁩﻿]/g;

export function hasInvisible(text: string): boolean {
  INVISIBLE.lastIndex = 0;
  return INVISIBLE.test(text);
}

/** Shows each bidi or zero-width character as a visible `⟨U+XXXX⟩` marker. */
export function revealInvisible(text: string): string {
  return text.replace(INVISIBLE, (c) => `⟨U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}⟩`);
}

/* ================= command splitting ================= */

/** Separators and redirections in bash, cmd.exe or PowerShell. Bash-quoted text holding one is asked. */
const SEPARATOR = /[&|;<>\n\r]/;
/** cmd.exe's escape character and variable expansion (which runs before cmd splits the line). */
const CMD_SPECIAL = /[\^%]/;
/** After an unquoted backslash: characters other shells read as live (a backslash escapes nothing there). */
const ESCAPED_LIVE = /[&|;<>"'`$(){}\n\r]/;
/** After a backslash inside double quotes: bash drops the backslash, cmd.exe and PowerShell keep it and read the character as live. */
const DQ_ESCAPED_LIVE = /["$`]/;

/**
 * Splits a shell command into the simple commands it runs, as word lists.
 * Returns undefined when the command cannot be split with certainty, or
 * when another shell could split it differently.
 */
export function splitCommand(command: string): string[][] | undefined {
  if (hasInvisible(command) || CMD_SPECIAL.test(command)) return undefined;
  const segments: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  const endWord = () => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endSegment = () => {
    endWord();
    if (words.length) segments.push(words);
    words = [];
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === "'") {
      const close = command.indexOf("'", i + 1);
      if (close < 0) return undefined;
      const text = command.slice(i + 1, close);
      if (SEPARATOR.test(text)) return undefined;
      word += text;
      inWord = true;
      i = close;
    } else if (c === '"') {
      let j = i + 1;
      let text = "";
      for (; j < command.length && command[j] !== '"'; j++) {
        const d = command[j];
        // Expansion inside double quotes runs code too.
        if (d === "`" || (d === "$" && command[j + 1] === "(") || SEPARATOR.test(d)) return undefined;
        if (d === "\\" && j + 1 < command.length) {
          const next = command[j + 1];
          if (DQ_ESCAPED_LIVE.test(next)) return undefined;
          // Bash drops the backslash only before `\` (and the live characters asked above).
          if (next === "\\") j++;
          text += command[j];
        } else text += d;
      }
      if (j >= command.length) return undefined;
      word += text;
      inWord = true;
      i = j;
    } else if (c === "\\") {
      if (i + 1 >= command.length || ESCAPED_LIVE.test(command[i + 1])) return undefined;
      word += command[i + 1];
      inWord = true;
      i++;
    } else if (c === "$" && command[i + 1] === "(") {
      const close = matchParen(command, i + 1);
      if (close < 0) return undefined;
      const inner = splitCommand(command.slice(i + 2, close));
      if (!inner) return undefined;
      segments.push(...inner);
      // The substitution's output becomes part of this word; mark it so it never matches literally.
      word += "\0";
      inWord = true;
      i = close;
    } else if (c === "`") {
      const close = command.indexOf("`", i + 1);
      if (close < 0) return undefined;
      const inner = splitCommand(command.slice(i + 1, close));
      if (!inner) return undefined;
      segments.push(...inner);
      word += "\0";
      inWord = true;
      i = close;
    } else if (c === ";" || c === "|" || c === "&" || c === "\n" || c === "\r") {
      endSegment();
    } else if (c === "<" || c === ">" || c === "(" || c === ")" || c === "{" || c === "}") {
      // Redirections, subshells and process substitution: ask.
      return undefined;
    } else if (c === " " || c === "\t") {
      endWord();
    } else {
      word += c;
      inWord = true;
    }
  }
  endSegment();
  return segments;
}

function matchParen(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")" && --depth === 0) return i;
  }
  return -1;
}

const words = (s: string) => s.trim().split(/\s+/).filter(Boolean);

/** True when every simple command in `command` starts with the words of some allowed prefix. */
export function commandAllowed(command: string, allowed: readonly string[]): boolean {
  const prefixes = allowed.map(words).filter((p) => p.length > 0);
  if (!prefixes.length) return false;
  const segments = splitCommand(command);
  if (!segments?.length) return false;
  return segments.every((seg) => prefixes.some((p) => p.length <= seg.length && p.every((w, i) => seg[i] === w)));
}

/** The command a permission request is about: the subject's command, or the tool's `rawInput.command`. */
export function commandOf(req: PermissionAsk): string | undefined {
  const s = req.subject;
  if (!s) return undefined;
  if (s.type === "command") return s.command;
  const raw = s.patch.rawInput as { command?: unknown } | null | undefined;
  const cmd = raw && typeof raw === "object" ? raw.command : undefined;
  if (typeof cmd === "string") return cmd;
  if (Array.isArray(cmd) && cmd.every((a) => typeof a === "string")) return cmd.join(" ");
  return undefined;
}

/* ================= decisions ================= */

const pick = (options: PermissionOption[], ...kinds: string[]): PermissionOption | undefined => {
  for (const k of kinds) {
    const o = options.find((x) => x.kind === k);
    if (o) return o;
  }
  return undefined;
};

export class PermissionPolicy {
  private readonly allowAll = new Set<string>();

  /** "Allow all" for one session, until it is turned off or the session ends. */
  setAllowAll(sessionId: string, on: boolean): void {
    if (on) this.allowAll.add(sessionId);
    else this.allowAll.delete(sessionId);
  }

  allowsAll(sessionId: string): boolean {
    return this.allowAll.has(sessionId);
  }

  /**
   * An answer given without asking, or undefined to ask the user.
   * `sessionIds` are the asking session and its parents.
   */
  decide(req: PermissionAsk, settings: PolicySettings, sessionIds: readonly string[] = [req.sessionId]): PermissionAnswer | undefined {
    const select = (o: PermissionOption | undefined): PermissionAnswer | undefined =>
      o ? { outcome: "selected", optionId: o.optionId } : undefined;
    if (settings.autoApprove === "always") return select(pick(req.options, "allow_always", "allow_once"));
    if (settings.autoApprove === "allowOnce") return select(pick(req.options, "allow_once"));
    if (sessionIds.some((id) => this.allowAll.has(id))) return select(pick(req.options, "allow_once", "allow_always"));
    const command = commandOf(req);
    if (command !== undefined && commandAllowed(command, settings.allowedCommands)) {
      return select(pick(req.options, "allow_once"));
    }
    return undefined;
  }
}
