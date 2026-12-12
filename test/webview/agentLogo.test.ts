// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { AgentLogo } from "../../webview/components/AgentLogo";
import type { AgentDescriptor } from "../../src/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
});

function show(agent: Partial<AgentDescriptor>): HTMLElement {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(React.createElement(AgentLogo, { agent: { id: "a", name: "A", source: "registry", ...agent } as AgentDescriptor })));
  return host;
}

describe("agent logo", () => {
  it("shows the stored icon the host serves", () => {
    const uri = "https://file+.vscode-resource.vscode-cdn.net/s/icons/a.svg";
    expect(show({ iconUri: uri }).querySelector("img")?.getAttribute("src")).toBe(uri);
  });

  it("tints a single-color icon with the theme", () => {
    const span = show({ iconUri: "https://x/icons/a.svg", iconMono: true }).querySelector("span.agent-logo") as HTMLElement;
    expect(span.style.backgroundColor.toLowerCase()).toBe("currentcolor");
    expect(span.style.maskImage || span.getAttribute("style")).toContain("icons/a.svg");
  });

  it("falls back to the generic agent glyph without an icon", () => {
    const host = show({});
    expect(host.querySelector("img")).toBeNull();
    expect(host.querySelector("svg")).not.toBeNull();
  });
});
