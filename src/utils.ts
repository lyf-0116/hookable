import type { NestedHooks, HookCallback } from "./types.ts";

export function flatHooks<T>(
  configHooks: NestedHooks<T>,
  hooks: T = {} as T,
  parentName?: string,
): T {
  for (const key in configHooks) {
    // @ts-ignore
    const subHook: T = configHooks[key];
    const name = parentName ? `${parentName}:${key}` : key;
    if (typeof subHook === "object" && subHook !== null) {
      flatHooks(subHook, hooks, name);
    } else if (typeof subHook === "function") {
      // @ts-ignore
      hooks[name] = subHook;
    }
  }
  return hooks as any;
}

export function mergeHooks<T>(...hooks: NestedHooks<T>[]): T {
  const finalHooks = {} as any;

  for (const hook of hooks) {
    const flatenHook = flatHooks(hook);
    for (const key in flatenHook) {
      if (finalHooks[key]) {
        finalHooks[key].push(flatenHook[key]);
      } else {
        finalHooks[key] = [flatenHook[key]];
      }
    }
  }

  for (const key in finalHooks) {
    if (finalHooks[key].length > 1) {
      const array = finalHooks[key];
      finalHooks[key] = (...arguments_: any[]) =>
        serial(array, (function_: any) => function_(...arguments_));
    } else {
      finalHooks[key] = finalHooks[key][0];
    }
  }

  return finalHooks as any;
}

export function serial<T>(tasks: T[], function_: (task: T) => Promise<any> | any): Promise<any> {
  // eslint-disable-next-line unicorn/no-array-reduce
  return tasks.reduce((promise, task) => promise.then(() => function_(task)), Promise.resolve());
}

export function aggregateErrors(errors: unknown[]): unknown {
  if (errors.length === 1) {
    return errors[0];
  }
  return new AggregateError(errors, "One or more hook errors occurred");
}

// https://developer.chrome.com/blog/devtools-modern-web-debugging/#linked-stack-traces

type CreateTask = (name?: string) => {
  run: (function_: () => Promise<any> | any) => Promise<any> | any;
};

declare global {
  interface Console {
    createTask?: CreateTask;
  }
}

const createTask = /* @__PURE__ */ (() => {
  if (console.createTask) {
    return console.createTask;
  }
  const defaultTask: ReturnType<CreateTask> = { run: (fn) => fn() };
  return () => defaultTask;
})();

export function callHooks(
  hooks: HookCallback[],
  args: any[],
  startIndex: number,
  task?: ReturnType<CreateTask>,
): Promise<any> | void {
  const errors: unknown[] = [];
  let rejected = false;

  const runNext = (index: number): Promise<any> | void => {
    for (let i = index; i < hooks.length; i += 1) {
      let result: any;
      try {
        result = task ? task.run(() => hooks[i](...args)) : hooks[i](...args);
      } catch (error) {
        // Keep running the remaining hooks; collect the error for the final rejection.
        errors.push(error);
        rejected = true;
        continue;
      }
      // Use thenable check to support cross-realm Promises (e.g. from vm/jiti).
      if (result && typeof (result as any).then === "function") {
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

  return runNext(startIndex);
}

export function serialTaskCaller(
  hooks: HookCallback[],
  args: any[],
  name: string,
): Promise<any> | void {
  if (hooks.length > 0) {
    return callHooks(hooks, args, 0, createTask(name));
  }
}

export function parallelTaskCaller(
  hooks: HookCallback[],
  args: any[],
  name: string,
): Promise<any> | void {
  if (hooks.length > 0) {
    const task = createTask(name);
    return Promise.allSettled(hooks.map((hook) => task.run(() => hook(...args)))).then(
      (results) => {
        const values: any[] = [];
        const errors: unknown[] = [];
        for (const result of results) {
          if (result.status === "fulfilled") {
            values.push(result.value);
          } else {
            errors.push(result.reason);
          }
        }
        if (errors.length > 0) {
          return Promise.reject(aggregateErrors(errors));
        }
        return values;
      },
    );
  }
}

/** @deprecated */
export function serialCaller(hooks: HookCallback[], arguments_?: any[]): Promise<any> {
  // eslint-disable-next-line unicorn/no-array-reduce
  return hooks.reduce(
    (promise, hookFunction) => promise.then(() => hookFunction(...(arguments_ || []))),
    Promise.resolve(),
  );
}

/** @deprecated */
export function parallelCaller(hooks: HookCallback[], args?: any[]): Promise<any> {
  return Promise.all(hooks.map((hook) => hook(...(args || []))));
}

export function callEachWith(callbacks: Array<(arg0: any) => any>, arg0?: any): void {
  // eslint-disable-next-line unicorn/no-useless-spread
  for (const callback of [...callbacks]) {
    callback(arg0);
  }
}
