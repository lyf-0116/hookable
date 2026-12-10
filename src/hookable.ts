import {
  flatHooks,
  parallelTaskCaller,
  serialTaskCaller,
  callEachWith,
  aggregateErrors,
} from "./utils.ts";

import type { DeprecatedHook, NestedHooks, HookCallback, HookKeys } from "./types.ts";

type InferCallback<HT, HN extends keyof HT> = HT[HN] extends HookCallback ? HT[HN] : never;
type InferSpyEvent<HT extends Record<string, any>> = {
  [key in keyof HT]: {
    name: key;
    args: Parameters<HT[key]>;
    context: Record<string, any>;
  };
}[keyof HT];

type QueueJob = () => any;
type QueueState = {
  active: number;
  running: boolean;
  jobs: QueueJob[];
};

export class Hookable<
  HooksT extends Record<string, any> = Record<string, HookCallback>,
  HookNameT extends HookKeys<HooksT> = HookKeys<HooksT>,
> {
  private _hooks: { [key: string]: HookCallback[] | undefined };
  private _hookQueues: Map<string, QueueState>;
  private _before?: HookCallback[];
  private _after?: HookCallback[];
  private _deprecatedHooks: Record<string, DeprecatedHook<HooksT>>;
  private _deprecatedMessages?: Set<string>;

  constructor() {
    this._hooks = {};
    this._hookQueues = new Map();
    this._before = undefined;
    this._after = undefined;
    this._deprecatedMessages = undefined;
    this._deprecatedHooks = {};

    // Allow destructuring hook and callHook functions out of instance object
    this.hook = this.hook.bind(this);
    this.callHook = this.callHook.bind(this);
    this.callHookWith = this.callHookWith.bind(this);
  }

  hook<NameT extends HookNameT>(
    name: NameT,
    function_: InferCallback<HooksT, NameT>,
    options: { allowDeprecated?: boolean } = {},
  ): () => void {
    if (!name || typeof function_ !== "function") {
      return () => {};
    }

    const originalName = name;
    let dep: DeprecatedHook<HooksT> | undefined;
    while (this._deprecatedHooks[name]) {
      dep = this._deprecatedHooks[name];
      name = dep.to as NameT;
    }
    if (dep && !options.allowDeprecated) {
      let message = dep.message;
      if (!message) {
        message =
          `${originalName} hook has been deprecated` + (dep.to ? `, please use ${dep.to}` : "");
      }
      if (!this._deprecatedMessages) {
        this._deprecatedMessages = new Set();
      }
      if (!this._deprecatedMessages.has(message)) {
        console.warn(message);
        this._deprecatedMessages.add(message);
      }
    }

    // Add name to hook for better debugging experience
    if (!function_.name) {
      try {
        Object.defineProperty(function_, "name", {
          get: () => "_" + name.replace(/\W+/g, "_") + "_hook_cb",
          configurable: true,
        });
      } catch {
        // ignore
      }
    }

    this._hooks[name] = this._hooks[name] || [];
    this._hooks[name]!.push(function_);

    return () => {
      if (function_) {
        this.removeHook(name, function_);
        // @ts-ignore
        function_ = undefined; // Free memory
      }
    };
  }

  hookOnce<NameT extends HookNameT>(
    name: NameT,
    function_: InferCallback<HooksT, NameT>,
  ): () => void {
    let _unreg: (() => void) | undefined;
    let _function: ((...arguments_: any) => any) | undefined = (...arguments_: any) => {
      if (typeof _unreg === "function") {
        _unreg();
      }
      _unreg = undefined;
      _function = undefined;
      return function_(...arguments_);
    };
    _unreg = this.hook(name, _function as typeof function_);
    return _unreg;
  }

  removeHook<NameT extends HookNameT>(name: NameT, function_: InferCallback<HooksT, NameT>): void {
    const hooks = this._hooks[name];

    if (hooks) {
      const index = hooks.indexOf(function_);

      if (index !== -1) {
        hooks.splice(index, 1);
      }

      if (hooks.length === 0) {
        this._hooks[name] = undefined;
      }
    }
  }

  clearHook<NameT extends HookNameT>(name: NameT): void {
    this._hooks[name] = undefined;
  }

  deprecateHook<NameT extends HookNameT>(
    name: NameT,
    deprecated: HookKeys<HooksT> | DeprecatedHook<HooksT>,
  ): void {
    this._deprecatedHooks[name] = typeof deprecated === "string" ? { to: deprecated } : deprecated;
    const _hooks = this._hooks[name] || [];
    this._hooks[name] = undefined;
    for (const hook of _hooks) {
      this.hook(name, hook as any);
    }
  }

  deprecateHooks(deprecatedHooks: Partial<Record<HookNameT, DeprecatedHook<HooksT>>>): void {
    for (const name in deprecatedHooks) {
      this.deprecateHook(name, deprecatedHooks[name] as DeprecatedHook<HooksT>);
    }
  }

  addHooks(configHooks: NestedHooks<HooksT>): () => void {
    const hooks = flatHooks<HooksT>(configHooks);
    // @ts-ignore
    const removeFns = Object.keys(hooks).map((key) => this.hook(key as HookNameT, hooks[key]));

    return () => {
      for (const unreg of removeFns) {
        unreg();
      }

      // Ensures that all fns are called once, and free all
      // unreg functions from memory.
      removeFns.length = 0;
    };
  }

  removeHooks(configHooks: NestedHooks<HooksT>): void {
    const hooks = flatHooks<HooksT>(configHooks);
    for (const key in hooks) {
      // @ts-ignore
      this.removeHook(key, hooks[key]);
    }
  }

  removeAllHooks(): void {
    this._hooks = {};
  }

  callHook<NameT extends HookNameT>(
    name: NameT,
    ...args: Parameters<InferCallback<HooksT, NameT>>
  ): Promise<any> | void {
    return this.callHookWith(serialTaskCaller, name, args);
  }

  callHookParallel<NameT extends HookNameT>(
    name: NameT,
    ...args: Parameters<InferCallback<HooksT, NameT>>
  ): Promise<any[]> | void {
    return this.callHookWith(parallelTaskCaller, name, args);
  }

  callHookWith<
    NameT extends HookNameT,
    CallFunction extends (
      hooks: HookCallback[],
      args: Parameters<InferCallback<HooksT, NameT>>,
      name: NameT,
    ) => any,
  >(
    caller: CallFunction,
    name: NameT,
    args: Parameters<InferCallback<HooksT, NameT>>,
  ): ReturnType<CallFunction> {
    const event = this._before || this._after ? { name, args, context: {} } : undefined;
    if (this._before) {
      callEachWith(this._before, event);
    }

    let state = this._hookQueues.get(name);

    if (!state) {
      // Fast path: no in-flight or queued call for this hook name.
      state = { active: 0, running: false, jobs: [] };
      this._hookQueues.set(name, state);
      return this._dispatch(
        state,
        caller,
        name,
        args as Parameters<InferCallback<HooksT, NameT>>,
        event,
      );
    }

    if (state.running) {
      // Nested callHook for the same hook name (re-entry): run it
      // immediately against its own snapshot instead of waiting behind the
      // outer call, which would otherwise deadlock.
      return this._runCall(caller, name, args as Parameters<InferCallback<HooksT, NameT>>, event);
    }

    // A call is in flight. Enqueue; the dispatcher starts this job in the
    // same microtask in which the previous call settles, snapshotting the
    // current hook table without leaving a gap for interleaving.
    return new Promise((resolve, reject) => {
      state!.jobs.push(() => {
        try {
          resolve(
            this._dispatch(
              state!,
              caller,
              name,
              args as Parameters<InferCallback<HooksT, NameT>>,
              event,
            ),
          );
        } catch (error) {
          reject(error);
        }
      });
    }) as ReturnType<CallFunction>;
  }

  private _dispatch<
    NameT extends HookNameT,
    CallFunction extends (
      hooks: HookCallback[],
      args: Parameters<InferCallback<HooksT, NameT>>,
      name: NameT,
    ) => any,
  >(
    state: QueueState,
    caller: CallFunction,
    name: NameT,
    args: Parameters<InferCallback<HooksT, NameT>>,
    event?: { name: NameT; args: Parameters<InferCallback<HooksT, NameT>>; context: {} },
  ): ReturnType<CallFunction> {
    state.active += 1;
    state.running = true;
    let result: any;
    try {
      result = this._runCall(caller, name, args, event);
    } finally {
      state.running = false;
    }
    if ((result as any) instanceof Promise) {
      return (result as Promise<any>).finally(() =>
        this._settleQueue(name, state),
      ) as ReturnType<CallFunction>;
    }
    this._settleQueue(name, state);
    return result;
  }

  private _settleQueue<NameT extends HookNameT>(name: NameT, state: QueueState): void {
    state.active -= 1;
    while (state.active === 0) {
      const nextJob = state.jobs.shift();
      if (!nextJob) {
        this._hookQueues.delete(name);
        return;
      }
      // Run the next call's snapshot + first hook in this same microtask,
      // before anything else can observe the settled queue. If the job
      // stays synchronous it settles immediately and the loop drains any
      // further queued synchronous calls.
      nextJob();
    }
  }

  private _runCall<
    NameT extends HookNameT,
    CallFunction extends (
      hooks: HookCallback[],
      args: Parameters<InferCallback<HooksT, NameT>>,
      name: NameT,
    ) => any,
  >(
    caller: CallFunction,
    name: NameT,
    args: Parameters<InferCallback<HooksT, NameT>>,
    event?: { name: NameT; args: Parameters<InferCallback<HooksT, NameT>>; context: {} },
  ): ReturnType<CallFunction> {
    // Snapshot at call start: hooks added or removed while this call is
    // running only affect subsequent calls.
    const result = caller(this._hooks[name] ? [...this._hooks[name]!] : [], args, name);

    if ((result as any) instanceof Promise) {
      return (result as Promise<any>).finally(() => {
        if (this._after && event) {
          callEachWith(this._after, event);
        }
      }) as ReturnType<CallFunction>;
    }
    if (this._after && event) {
      callEachWith(this._after, event);
    }
    return result;
  }

  beforeEach(function_: (event: InferSpyEvent<HooksT>) => void): () => void {
    this._before = this._before || [];
    this._before.push(function_);
    return () => {
      if (this._before !== undefined) {
        const index = this._before.indexOf(function_);
        if (index !== -1) {
          this._before.splice(index, 1);
        }
      }
    };
  }

  afterEach(function_: (event: InferSpyEvent<HooksT>) => void): () => void {
    this._after = this._after || [];
    this._after.push(function_);
    return () => {
      if (this._after !== undefined) {
        const index = this._after.indexOf(function_);
        if (index !== -1) {
          this._after.splice(index, 1);
        }
      }
    };
  }
}

export function createHooks<T extends Record<string, any>>(): Hookable<T> {
  return new Hookable<T>();
}

export class HookableCore<
  HooksT extends Record<string, any> = Record<string, HookCallback>,
  HookNameT extends HookKeys<HooksT> = HookKeys<HooksT>,
> {
  protected _hooks: { [key: string]: HookCallback[] | undefined };

  constructor() {
    this._hooks = {};
  }

  hook<NameT extends HookNameT>(name: NameT, fn: InferCallback<HooksT, NameT>): () => void {
    if (!name || typeof fn !== "function") {
      return () => {};
    }
    this._hooks[name] = this._hooks[name] || [];
    this._hooks[name]!.push(fn);
    return () => {
      if (fn) {
        this.removeHook(name, fn);
        // @ts-ignore
        fn = undefined; // Free memory
      }
    };
  }

  removeHook<NameT extends HookNameT>(name: NameT, function_: InferCallback<HooksT, NameT>): void {
    const hooks = this._hooks[name];

    if (hooks) {
      const index = hooks.indexOf(function_);

      if (index !== -1) {
        hooks.splice(index, 1);
      }

      if (hooks.length === 0) {
        this._hooks[name] = undefined;
      }
    }
  }

  callHook<NameT extends HookNameT>(
    name: NameT,
    ...args: Parameters<InferCallback<HooksT, NameT>>
  ): Promise<any> | void {
    const hooks = this._hooks[name];
    if (!hooks || hooks.length === 0) {
      return;
    }
    const snapshot = hooks.slice();
    const errors: unknown[] = [];
    let rejected = false;

    const runNext = (index: number): Promise<any> | void => {
      for (let i = index; i < snapshot.length; i += 1) {
        let result: any;
        try {
          result = snapshot[i](...args);
        } catch (error) {
          errors.push(error);
          rejected = true;
          continue;
        }
        if (result && typeof result.then === "function") {
          return Promise.resolve(result).then(
            () => runNext(i + 1),
            (error) => {
              errors.push(error);
              rejected = true;
              return runNext(i + 1);
            },
          );
        }
      }
      if (rejected) {
        return Promise.reject(aggregateErrors(errors));
      }
    };

    return runNext(0);
  }
}
