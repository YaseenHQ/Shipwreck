import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Director, isAborted } from "../../src/host/director";

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};

describe("Director", () => {
  it("runs one command at a time, and a newer one supersedes the running and the waiting", async () => {
    const d = new Director();
    const gate = deferred();
    const seen: string[] = [];
    let firstSignal: AbortSignal | undefined;
    const first = d.run("open t1", async (signal) => {
      firstSignal = signal;
      seen.push("t1 start");
      await gate.promise;
      seen.push("t1 end");
      return "t1";
    });
    const second = d.run("open t2", async () => {
      seen.push("t2 start");
      return "t2";
    });
    const third = d.run("open t3", async () => {
      seen.push("t3 start");
      return "t3";
    });
    await Promise.resolve();
    expect(firstSignal?.aborted).toBe(true);
    gate.resolve();

    await expect(first).rejects.toSatisfy(isAborted);
    await expect(second).rejects.toSatisfy(isAborted);
    await expect(third).resolves.toBe("t3");
    // t2 never started, and t3 started only after t1 settled.
    expect(seen).toEqual(["t1 start", "t1 end", "t3 start"]);
  });

  it("keeps a command's own failure when it was not superseded", async () => {
    const d = new Director();
    await expect(d.run("load", async () => Promise.reject(new Error("agent gone")))).rejects.toThrow("agent gone");
    await expect(d.run("next", async () => 1)).resolves.toBe(1);
  });

  it("under any interleaving: never two at once, only the newest applies, superseded ones never start", async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), fc.array(fc.nat(3), { minLength: 1, maxLength: 6 }), async (s, awaits) => {
        const d = new Director();
        let active = 0;
        let maxActive = 0;
        let applied: number | undefined;
        const startedAborted: number[] = [];
        const outcomes: Promise<string>[] = [];
        let submitted = 0;
        const submitAll = awaits.map((n, i) =>
          s.schedule(Promise.resolve(), `submit ${i}`).then(() => {
            const index = submitted++;
            outcomes.push(
              d
                .run(`c${index}`, async (signal) => {
                  if (signal.aborted) startedAborted.push(index);
                  active++;
                  maxActive = Math.max(maxActive, active);
                  for (let k = 0; k < n; k++) await s.schedule(Promise.resolve(), `c${index} step ${k}`);
                  active--;
                  return index;
                })
                .then(
                  (v) => {
                    applied = v; // what a caller would commit
                    return "ok";
                  },
                  (e: unknown) => (isAborted(e) ? "aborted" : "error"),
                ),
            );
          }),
        );
        await s.waitFor(Promise.all(submitAll));
        await s.waitFor(Promise.all(outcomes));
        const results = await Promise.all(outcomes);
        expect(maxActive).toBeLessThanOrEqual(1);
        expect(startedAborted).toEqual([]);
        expect(results.at(-1)).toBe("ok");
        expect(applied).toBe(awaits.length - 1);
        expect(results).not.toContain("error");
      }),
      { numRuns: 300 },
    );
  });
});
