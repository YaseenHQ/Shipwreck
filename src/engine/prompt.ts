/**
 * Prompt building: composer text plus attachments -> the ContentBlocks sent
 * to the agent and the Parts shown in the transcript.
 *
 * Replaces src/promptAttachments.ts and src/attachments.ts, on the
 * protocol-neutral ContentBlock instead of SDK types.
 */

import type { Attachment } from "../types";
import type { AgentCaps, ContentBlock, Part } from "../protocol";

export const IMAGE_LIMIT = 5 * 1024 * 1024;
export const TEXT_LIMIT = 1024 * 1024;

const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

export function imageMimeType(name: string, mimeType = ""): string | undefined {
  return Object.values(IMAGE_TYPES).includes(mimeType) ? mimeType : IMAGE_TYPES[name.split(".").pop()?.toLowerCase() ?? ""];
}

export function attachmentSizeError(size: number, image: boolean): string | undefined {
  if (size <= (image ? IMAGE_LIMIT : TEXT_LIMIT)) return undefined;
  return image ? "Image exceeds 5 MB." : "Text file exceeds 1 MB.";
}

/** An attachment from a file's bytes: an image, a UTF-8 text file, or a rejection with the reason. */
export function attachmentFromBytes(uri: string, name: string, bytes: Uint8Array, mimeType = ""): Attachment {
  const image = imageMimeType(name, mimeType);
  const error = attachmentSizeError(bytes.byteLength, !!image);
  if (error) return { uri, name, kind: "rejected", error };
  if (image) {
    let binary = "";
    for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
    return { uri, name, kind: "image", data: btoa(binary), mimeType: image };
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (/[\u0000-\u0008\u000e-\u001f]/.test(text)) throw new Error("binary");
    return { uri, name, kind: "text-file", text, mimeType: mimeType || "text/plain" };
  } catch {
    return { uri, name, kind: "rejected", error: "Binary files aren't supported." };
  }
}

/** Why an attachment cannot be sent to this agent, or undefined when it can. */
export function attachmentError(att: Attachment, images: boolean): string | undefined {
  if (att.kind === "rejected") return att.error;
  if (att.kind === "image") {
    const pad = att.data.endsWith("==") ? 2 : att.data.endsWith("=") ? 1 : 0;
    const size = Math.floor((att.data.length * 3) / 4) - pad;
    return attachmentSizeError(size, true) ?? (!images ? "This agent doesn't support images." : undefined);
  }
  if (att.kind === "text-file") return attachmentSizeError(new TextEncoder().encode(att.text).byteLength, false);
  return undefined;
}

export interface BuiltPrompt {
  blocks: ContentBlock[];
  parts: Part[];
  /** Attachments left out, one line each. */
  warnings: string[];
}

/** A fence longer than any backtick run in `text`. */
function fenceFor(text: string): string {
  let n = 3;
  for (const m of text.matchAll(/`+/g)) n = Math.max(n, m[0].length + 1);
  return "`".repeat(n);
}

/**
 * Builds the prompt. Images go only to agents that take them; file text is
 * embedded as a resource when the agent takes embedded context, else fenced
 * in a text block; other references become resource links.
 */
export async function buildPrompt(
  text: string,
  attachments: readonly Attachment[],
  caps: Pick<AgentCaps, "image" | "embeddedContext">,
  readText: (att: Attachment) => Promise<string | null> = () => Promise.resolve(null),
): Promise<BuiltPrompt> {
  const blocks: ContentBlock[] = [];
  const parts: Part[] = [];
  const warnings: string[] = [];
  if (text.trim()) {
    blocks.push({ type: "text", text });
    parts.push({ type: "text", text });
  }
  for (const att of attachments) {
    const error = attachmentError(att, caps.image);
    if (error) {
      warnings.push(`${att.name}: ${error}`);
      continue;
    }
    if (att.kind === "rejected") continue;
    if (att.kind === "image") {
      const image: ContentBlock = { type: "image", data: att.data, mimeType: att.mimeType };
      blocks.push(image);
      parts.push(image);
      continue;
    }
    const uri = att.range ? `${att.uri}#L${att.range.startLine}-${att.range.endLine}` : att.uri;
    const name = att.range ? `${att.name}:${att.range.startLine}-${att.range.endLine}` : att.name;
    const diagnostics = att.fileContext?.diagnostics;
    if (diagnostics?.items.length) {
      const lines = diagnostics.items.map((d) => `L${d.line} ${d.severity}${d.code ? ` ${d.code}` : ""} ${d.message}`);
      const omitted = diagnostics.error + diagnostics.warning - diagnostics.items.length;
      if (omitted > 0) lines.push(`${omitted} more problems omitted.`);
      blocks.push({ type: "text", text: `Problems in ${att.name}:\n${lines.join("\n")}` });
    }
    if (att.kind === "text-file") {
      if (caps.embeddedContext) {
        blocks.push({ type: "resource", uri, mimeType: att.mimeType, text: att.text });
      } else {
        const fence = fenceFor(att.text);
        blocks.push({ type: "text", text: `File: ${att.name}\n${fence}\n${att.text}\n${fence}` });
      }
      parts.push({ type: "resource", uri, mimeType: att.mimeType, text: att.text });
      continue;
    }
    if (att.kind === "folder" || (att.contextSource === "active-editor" && !att.range)) {
      blocks.push({ type: "resource_link", uri: att.uri, name: att.name });
    } else if (caps.embeddedContext) {
      const content = att.text ?? (await readText(att));
      blocks.push(
        content != null
          ? { type: "resource", uri, mimeType: att.mimeType ?? "text/plain", text: content }
          : { type: "resource_link", uri, name: att.name, mimeType: att.mimeType },
      );
    } else {
      blocks.push({ type: "resource_link", uri, name: att.name, mimeType: att.mimeType });
      if (att.text != null && (att.kind === "selection" || att.kind === "terminal")) blocks.push({ type: "text", text: att.text });
    }
    parts.push({ type: "resource_link", uri, name, mimeType: att.mimeType });
  }
  return { blocks, parts, warnings };
}
