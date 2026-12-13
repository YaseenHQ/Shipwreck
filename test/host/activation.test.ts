/*
 * What activation and a hidden chat view cost: work that only a view needs
 * waits for the view.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentService } from "../../src/agents/service";
import { startHost, type ExtensionHost } from "./fakes/extensionHost";

vi.mock("child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("child_process")>();
  const { fakeAgents } = await import("./fakes/fakeAgent.js");
  return { ...real, spawn: (cmd: string, args: string[]) => fakeAgents.current.spawn(cmd, args) };
});

let host: ExtensionHost | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await host?.dispose();
  host = undefined;
});

describe("activation", () => {
  it("builds the agent catalog when the first chat view opens, not before", async () => {
    const built = vi.spyOn(AgentService.prototype, "descriptors");
    host = await startHost({ agents: ["A"] });
    expect(built).not.toHaveBeenCalled();

    const view = host.openView();
    view.hello();
    const init = view.sentOfType("init")[0];
    expect(init.state.agents.list.map((a) => a.id)).toEqual(["custom:A"]);
    expect(built).toHaveBeenCalled();
  });
});
