import { describe, test, expect } from "vitest";
import { Hookable, HookableCore } from "../src/index.ts";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("Hookable error aggregation", () => {
  test("keeps running remaining hooks after one throws and rejects with the collected errors", async () => {
    const hooks = new Hookable<{ test(): void }>();
    const order: number[] = [];
    const first = new Error("first");
    const second = new Error("second");

    hooks.hook("test", () => {
      order.push(1);
    });
    hooks.hook("test", () => {
      order.push(2);
      throw first;
    });
    hooks.hook("test", async () => {
      await tick();
      order.push(3);
    });
    hooks.hook("test", () => {
      order.push(4);
      return Promise.reject(second);
    });
    hooks.hook("test", () => {
      order.push(5);
    });

    await expect(hooks.callHook("test")).rejects.toMatchObject({
      name: "AggregateError",
      errors: [first, second],
    });
    expect(order).toEqual([1, 2, 3, 4, 5]);
  });

  test("rejects with the single error itself when only one hook fails", async () => {
    const hooks = new Hookable<{ test(): void }>();
    const error = new Error("only");
    hooks.hook("test", () => {
      throw error;
    });
    hooks.hook("test", () => {});

    await expect(hooks.callHook("test")).rejects.toThrow(error);
  });

  test("parallel call aggregates errors without stopping sibling hooks", async () => {
    const hooks = new Hookable<{ test(): Promise<void> }>();
    let ran = false;
    hooks.hook("test", async () => {
      await tick();
      throw new Error("a");
    });
    hooks.hook("test", async () => {
      await tick();
      ran = true;
    });
    hooks.hook("test", async () => {
      await tick();
      throw new Error("b");
    });

    await expect(hooks.callHookParallel("test")).rejects.toMatchObject({
      name: "AggregateError",
    });
    expect(ran).toBe(true);
  });
});

describe("Hookable serial call isolation", () => {
  test("serial callbacks of one call are never interleaved with another call", async () => {
    const hooks = new Hookable<{ test(id: string): Promise<void> }>();
    const events: string[] = [];

    hooks.hook("test", async (id: string) => {
      events.push(`${id}:1`);
      await tick();
      events.push(`${id}:2`);
    });
    hooks.hook("test", async (id: string) => {
      events.push(`${id}:3`);
      await tick();
      events.push(`${id}:4`);
    });

    await Promise.all([hooks.callHook("test", "A"), hooks.callHook("test", "B")]);

    expect(events).toEqual(["A:1", "A:2", "A:3", "A:4", "B:1", "B:2", "B:3", "B:4"]);
  });

  test("different hook names are not blocked by each other", async () => {
    const hooks = new Hookable<{ a(): Promise<void>; b(): Promise<void> }>();
    const events: string[] = [];

    hooks.hook("a", async () => {
      events.push("a:start");
      await tick();
      events.push("a:end");
    });
    hooks.hook("b", async () => {
      events.push("b:start");
      await tick();
      events.push("b:end");
    });

    await Promise.all([hooks.callHook("a"), hooks.callHook("b")]);

    expect(events).toEqual(["a:start", "b:start", "a:end", "b:end"]);
  });

  test("survives 1000 concurrent overlapping calls without interleaving or dropped errors", async () => {
    const hooks = new Hookable<{ test(id: number): Promise<void> }>();
    let callsInProgress = 0;
    let maxActive = 0;
    const seen = new Set<number>();

    const guard = async (id: number) => {
      seen.add(id);
      callsInProgress += 1;
      maxActive = Math.max(maxActive, callsInProgress);
      await Promise.resolve();
      await Promise.resolve();
      callsInProgress -= 1;
    };
    hooks.hook("test", guard);
    hooks.hook("test", guard);

    const results = await Promise.allSettled(
      Array.from({ length: 1000 }, (_, index) => hooks.callHook("test", index)),
    );

    expect(results.every((result) => result.status === "fulfilled")).toBe(true);
    expect(maxActive).toBe(1);
    expect(seen.size).toBe(1000);
  });
});

describe("Hookable snapshot semantics", () => {
  test("hooks added during a call only run on the next call", async () => {
    const hooks = new Hookable<{ test(): void }>();
    const calls: string[] = [];

    hooks.hook("test", () => {
      calls.push("first");
      hooks.hook("test", () => {
        calls.push("added");
      });
    });

    await hooks.callHook("test");
    expect(calls).toEqual(["first"]);

    await hooks.callHook("test");
    expect(calls).toEqual(["first", "first", "added"]);
  });

  test("hooks removed during a call still finish the current call and are gone afterwards", async () => {
    const hooks = new Hookable<{ test(): void }>();
    const calls: string[] = [];
    const remove = hooks.hook("test", () => {
      calls.push("a");
      remove();
    });
    hooks.hook("test", () => {
      calls.push("b");
    });

    await hooks.callHook("test");
    expect(calls).toEqual(["a", "b"]);

    calls.length = 0;
    await hooks.callHook("test");
    expect(calls).toEqual(["b"]);
  });

  test("re-registering after a bulk unload never brings old callbacks back", async () => {
    const hooks = new Hookable<{ test(): void }>();
    const oldCalls: string[] = [];
    const newCalls: string[] = [];

    const unregister = hooks.addHooks({
      test: () => {
        oldCalls.push("old1");
      },
    });
    const oldCallback = () => {
      oldCalls.push("old2");
    };
    hooks.hook("test", oldCallback);

    unregister();
    hooks.removeHook("test", oldCallback);
    expect((hooks as any)._hooks["test"]).toBeUndefined();

    hooks.hook("test", () => {
      newCalls.push("new");
    });

    // Interleave registrations with calls to make sure no stale snapshot leaks.
    for (let i = 0; i < 100; i += 1) {
      await hooks.callHook("test");
    }

    expect(oldCalls).toEqual([]);
    expect(newCalls).toHaveLength(100);
    expect((hooks as any)._hooks["test"]).toHaveLength(1);
  });

  test("nested re-entrant calls do not deadlock and keep their own snapshots", async () => {
    const hooks = new Hookable<{ test(depth: number): void }>();
    const calls: string[] = [];

    hooks.hook("test", (depth: number) => {
      calls.push(`outer:${depth}`);
      if (depth === 0) {
        hooks.callHook("test", 1);
      }
    });

    await hooks.callHook("test", 0);
    expect(calls).toEqual(["outer:0", "outer:1"]);
  });

  test("re-entrant calls inside an async call keep the queue balanced", async () => {
    const hooks = new Hookable<{ test(id: string): void | Promise<void> }>();
    const calls: string[] = [];

    hooks.hook("test", (id: string) => {
      calls.push(id);
    });
    hooks.hook("test", async (id: string) => {
      if (id === "outer") {
        // Re-enter synchronously while the outer call is on the async path.
        hooks.callHook("test", "nested");
        await tick();
      }
    });

    const outer = hooks.callHook("test", "outer");
    const queued = hooks.callHook("test", "queued");
    await Promise.all([outer, queued]);

    expect(calls).toContain("nested");
    expect(calls).toContain("queued");
    expect((hooks as any)._hookQueues.size).toBe(0);
  });

  test("queued calls observe hook table changes made by earlier calls", async () => {
    const hooks = new Hookable<{ test(): void | Promise<void> }>();
    const calls: string[] = [];

    hooks.hook("test", async () => {
      calls.push("a");
      await tick();
      hooks.hook("test", () => {
        calls.push("added");
      });
    });

    await Promise.all([hooks.callHook("test"), hooks.callHook("test")]);
    expect(calls).toEqual(["a", "a", "added"]);
  });
});

describe("HookableCore error aggregation", () => {
  test("keeps running remaining hooks after a failure", async () => {
    const hooks = new HookableCore<{ test(): void }>();
    const order: number[] = [];
    const error = new Error("boom");

    hooks.hook("test", () => {
      order.push(1);
    });
    hooks.hook("test", () => {
      order.push(2);
      throw error;
    });
    hooks.hook("test", async () => {
      await tick();
      order.push(3);
    });

    await expect(hooks.callHook("test")).rejects.toThrow(error);
    expect(order).toEqual([1, 2, 3]);
  });
});

describe("Hookable cleanup without retention", () => {
  test("unload then re-register under concurrent calls never revives old hooks", async () => {
    const hooks = new Hookable<{ a(): void; b(): void }>();
    const old: string[] = [];
    const fresh: string[] = [];

    const removeBatch = hooks.addHooks({
      a: () => {
        old.push("a1");
      },
      b: () => {
        old.push("b1");
      },
    });
    const solo = () => {
      old.push("solo");
    };
    hooks.hook("a", solo);

    removeBatch();
    hooks.removeHook("a", solo);

    // Every call starting after the unload must only see the new table.
    const inflight = Array.from({ length: 50 }, () => hooks.callHook("a"));
    await Promise.all(inflight);

    expect((hooks as any)._hooks["a"]).toBeUndefined();
    expect((hooks as any)._hooks["b"]).toBeUndefined();

    hooks.hook("a", () => {
      fresh.push("new-a");
    });
    for (let i = 0; i < 200; i += 1) {
      // Mix awaited and fire-and-forget overlapping calls.
      if (i % 3 === 0) {
        hooks.callHook("a");
      } else {
        await hooks.callHook("a");
      }
    }
    await tick();

    expect(old).toEqual([]);
    expect(fresh.length).toBeGreaterThan(0);
    expect((hooks as any)._hooks["a"]).toHaveLength(1);
    expect((hooks as any)._hookQueues.size).toBe(0);
  });

  test("clearHook while a call is queued does not leak the queue", async () => {
    const hooks = new Hookable<{ test(): Promise<void> }>();
    hooks.hook("test", async () => {
      await tick();
    });
    const p1 = hooks.callHook("test");
    const p2 = hooks.callHook("test");
    hooks.clearHook("test");
    await Promise.all([p1, p2]);
    expect((hooks as any)._hookQueues.size).toBe(0);
  });

  test("rejected queued calls release the queue and still run followers", async () => {
    const hooks = new Hookable<{ test(): Promise<void> }>();
    const order: number[] = [];
    hooks.hook("test", async () => {
      await tick();
      order.push(1);
      throw new Error("x");
    });
    const p1 = hooks.callHook("test");
    const p2 = Promise.resolve(hooks.callHook("test")).then(
      () => order.push(2),
      () => order.push(2),
    );
    await expect(p1).rejects.toThrow("x");
    await p2;
    expect(order).toEqual([1, 1, 2]);
    expect((hooks as any)._hookQueues.size).toBe(0);
  });

  test("1000 concurrent calls leave no queue state behind", async () => {
    const hooks = new Hookable<{ test(): Promise<void> }>();
    hooks.hook("test", async () => {
      await Promise.resolve();
    });
    await Promise.all(Array.from({ length: 1000 }, () => hooks.callHook("test")));
    expect((hooks as any)._hookQueues.size).toBe(0);
  });
});
