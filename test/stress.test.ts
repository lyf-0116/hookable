import { describe, test, expect } from "vitest";
import { Hookable } from "../src/index.ts";

const tick = () => new Promise<void>((r) => setImmediate(r));

describe("stress", () => {
  test("mixed sync/async/error/dynamic across 500 concurrent calls, x5 rounds", async () => {
    for (let round = 0; round < 5; round++) {
      const hooks = new Hookable<{ test(id: number): void | Promise<void>; other(): void }>();
      const log: string[] = [];
      let runningCalls = 0;
      let maxConcurrent = 0;

      const guard = (_id: number) => {
        runningCalls += 1;
        maxConcurrent = Math.max(maxConcurrent, runningCalls);
        return Promise.resolve().then(() => {
          runningCalls -= 1;
        });
      };
      hooks.hook("test", guard);
      hooks.hook("test", (id) => {
        if (id % 37 === 0) {
          throw new Error(`boom-${id}`);
        }
      });
      hooks.hook("test", async (id) => {
        if (id % 11 === 0) {
          // Dynamic add/remove while calls are in flight. The added hook
          // only becomes visible to later calls (snapshot semantics).
          const unreg = hooks.hook("test", () => {
            log.push(`dyn-${id}`);
          });
          await tick();
          unreg();
        } else {
          await Promise.resolve();
        }
      });
      hooks.hook("other", () => {
        log.push("other");
      });

      const results = await Promise.allSettled(
        Array.from({ length: 500 }, (_, i) => hooks.callHook("test", i)),
      );
      const rejected = results.filter((r) => r.status === "rejected");
      // ids divisible by 37 in [0,500): 0,37,...,481 => 14
      expect(rejected).toHaveLength(14);
      expect(maxConcurrent).toBe(1);
      expect((hooks as any)._hookQueues.size).toBe(0);

      // Dynamic hooks must not persist after their unregister.
      hooks.callHook("other");
      await hooks.callHook("test", 99999);
      expect(log.filter((m) => m.startsWith("dyn-"))).toEqual([]);
      // table only holds the 3 static test hooks + other
      expect((hooks as any)._hooks["test"]).toHaveLength(3);
      expect((hooks as any)._hookQueues.size).toBe(0);
    }
  });

  test("parallel and serial calls for the same name share the queue", async () => {
    const hooks = new Hookable<{ test(): Promise<void> }>();
    const events: string[] = [];
    hooks.hook("test", async () => {
      events.push("start");
      await tick();
      events.push("end");
    });
    await Promise.all([
      hooks.callHook("test"),
      hooks.callHookParallel("test"),
      hooks.callHook("test"),
    ]);
    // no interleaving: starts/ends pair up
    expect(events).toEqual(["start", "end", "start", "end", "start", "end"]);
    expect((hooks as any)._hookQueues.size).toBe(0);
  });
});
