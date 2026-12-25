export interface AsyncLock {
  run<T>(fn: () => Promise<T>): Promise<T>;
  isLocked?(): boolean;
}

export function createAsyncLock(): AsyncLock {
  let tail: Promise<void> = Promise.resolve();
  let pending = 0;
  return {
    run<T>(fn: () => Promise<T>): Promise<T> {
      pending += 1;
      const next = tail.then(fn, fn);
      const release = () => {
        pending -= 1;
      };
      tail = next.then(release, release);
      return next;
    },
    isLocked(): boolean {
      return pending > 0;
    },
  };
}

export interface OrderedItem<T> {
  readonly item: T;
  readonly index: number;
  readonly weight: number;
}

export function orderByLpt<T>(items: readonly T[], weightOf: (item: T) => number): OrderedItem<T>[] {
  return items
    .map((item, index) => ({ item, index, weight: weightOf(item) }))
    .sort((a, b) => {
      if (b.weight !== a.weight) return b.weight - a.weight;
      return a.index - b.index;
    });
}

export interface ConcurrencyOptions {
  readonly shouldStop?: () => boolean;
}

export async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  options: ConcurrencyOptions = {},
): Promise<Array<R | undefined>> {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError(`concurrency must be a positive integer (got ${concurrency})`);
  }
  const results = new Array<R | undefined>(items.length);
  if (items.length === 0) return results;

  let cursor = 0;
  let firstError: unknown;
  let hasError = false;
  const workerCount = Math.min(concurrency, items.length);

  const runWorker = async (): Promise<void> => {
    while (true) {
      if (hasError || options.shouldStop?.()) return;
      const idx = cursor;
      if (idx >= items.length) return;
      cursor += 1;
      try {
        results[idx] = await worker(items[idx]!, idx);
      } catch (error) {
        if (!hasError) {
          hasError = true;
          firstError = error;
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  if (hasError) throw firstError;
  return results;
}

export interface DagNode {
  readonly id: string;
  readonly deps: readonly string[];
}

export interface DagRunResult<R> {
  readonly results: ReadonlyMap<string, R>;
  readonly failedNodeId?: string;
}

export async function runDag<N extends DagNode, R>(
  nodes: readonly N[],
  runNode: (node: N, completed: ReadonlyMap<string, R>) => Promise<R>,
  options: { readonly concurrency?: number; readonly shouldStopAfter?: (node: N, result: R) => boolean } = {},
): Promise<DagRunResult<R>> {
  const concurrency = options.concurrency ?? nodes.length;
  if (nodes.length === 0) return { results: new Map() };
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError(`concurrency must be a positive integer (got ${concurrency})`);
  }

  const byId = new Map<string, N>();
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const node of nodes) {
    if (byId.has(node.id)) {
      throw new Error(`Duplicate DAG node id: ${node.id}`);
    }
    byId.set(node.id, node);
    inDegree.set(node.id, node.deps.length);
    dependents.set(node.id, []);
  }

  for (const node of nodes) {
    for (const dep of node.deps) {
      if (!byId.has(dep)) {
        throw new Error(`DAG node "${node.id}" depends on unknown node "${dep}"`);
      }
      dependents.get(dep)!.push(node.id);
    }
  }

  const remaining = new Map(inDegree);
  const ready: string[] = [];
  for (const node of nodes) {
    if (remaining.get(node.id) === 0) ready.push(node.id);
  }

  let reachableCount = 0;
  const checkQueue = [...ready];
  while (checkQueue.length > 0) {
    const id = checkQueue.shift()!;
    reachableCount += 1;
    for (const nextId of dependents.get(id)!) {
      const deg = remaining.get(nextId)! - 1;
      remaining.set(nextId, deg);
      if (deg === 0) checkQueue.push(nextId);
    }
  }
  if (reachableCount !== nodes.length) {
    throw new Error("DAG contains a cycle");
  }

  const results = new Map<string, R>();
  const activeInDegree = new Map(inDegree);
  const queue = [...ready];
  let stopped = false;
  let failedNodeId: string | undefined;
  let firstError: unknown;
  let hasError = false;
  let inFlight = 0;

  return await new Promise<DagRunResult<R>>((resolve, reject) => {
    const recordError = (error: unknown) => {
      stopped = true;
      if (!hasError) {
        hasError = true;
        firstError = error;
      }
    };

    const maybeFinish = () => {
      if (inFlight > 0) return;
      if (hasError) {
        reject(firstError);
        return;
      }
      resolve({ results, ...(failedNodeId !== undefined ? { failedNodeId } : {}) });
    };

    const launch = () => {
      try {
        while (!stopped && !hasError && inFlight < concurrency && queue.length > 0) {
          const id = queue.shift()!;
          const node = byId.get(id)!;
          inFlight += 1;
          void Promise.resolve()
            .then(() => runNode(node, results))
            .then(
              (value) => {
                inFlight -= 1;
                results.set(id, value);
                try {
                  if (options.shouldStopAfter?.(node, value)) {
                    stopped = true;
                    if (failedNodeId === undefined) failedNodeId = id;
                  } else {
                    for (const nextId of dependents.get(id)!) {
                      const deg = activeInDegree.get(nextId)! - 1;
                      activeInDegree.set(nextId, deg);
                      if (deg === 0) queue.push(nextId);
                    }
                  }
                } catch (error) {
                  recordError(error);
                }
                launch();
                maybeFinish();
              },
              (error) => {
                inFlight -= 1;
                recordError(error);
                maybeFinish();
              },
            );
        }
      } catch (error) {
        recordError(error);
      }
      maybeFinish();
    };

    launch();
  });
}
