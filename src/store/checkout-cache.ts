import type { CheckoutInfo } from "../acp/git-checkout.js";

export type CheckoutReader = (cwd: string) => Promise<CheckoutInfo>;

const DEFAULT_MAX_CONCURRENT = 2;

/**
 * Checkout lookups for session folders, kept beside `SessionStore` and never persisted.
 * One read per folder at a time: a refresh during a read runs once more after it. Reads are
 * limited to `maxConcurrent`; a result for a folder dropped (or a cache disposed) meanwhile
 * is discarded.
 */
export class CheckoutCache {
  private readonly results = new Map<string, CheckoutInfo>();
  private readonly discarded = new Set<string>();
  private readonly inFlight = new Set<string>();
  private readonly rerun = new Set<string>();
  private readonly queue: string[] = [];
  private disposed = false;

  constructor(
    private readonly read: CheckoutReader,
    private readonly onChange: () => void,
    private readonly maxConcurrent: number = DEFAULT_MAX_CONCURRENT,
  ) {}

  get(cwd: string): CheckoutInfo | undefined {
    return this.results.get(cwd);
  }

  refresh(cwds: Iterable<string>): void {
    if (this.disposed) return;
    for (const cwd of cwds) {
      if (!cwd) continue;
      if (this.inFlight.has(cwd)) this.rerun.add(cwd);
      else if (!this.queue.includes(cwd)) this.queue.push(cwd);
    }
    this.pump();
  }

  /** Look up any folder in `cwds` that is not already cached, in flight, or queued. */
  ensure(cwds: Iterable<string>): void {
    if (this.disposed) return;
    for (const cwd of cwds) {
      if (!cwd) continue;
      if (this.inFlight.has(cwd)) {
        if (this.discarded.has(cwd)) this.rerun.add(cwd);
      } else if (!this.results.has(cwd) && !this.queue.includes(cwd)) {
        this.queue.push(cwd);
      }
    }
    this.pump();
  }

  /** Forget every folder not in `keep`; their reads in flight are discarded when they land. */
  retain(keep: ReadonlySet<string>): void {
    const known = new Set([...this.results.keys(), ...this.inFlight, ...this.queue]);
    for (const cwd of known) {
      if (keep.has(cwd)) continue;
      this.results.delete(cwd);
      this.rerun.delete(cwd);
      if (this.inFlight.has(cwd)) this.discarded.add(cwd);
    }
    for (let i = this.queue.length - 1; i >= 0; i -= 1) {
      if (!keep.has(this.queue[i]!)) this.queue.splice(i, 1);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.queue.length = 0;
    this.rerun.clear();
    this.results.clear();
  }

  private pump(): void {
    while (!this.disposed && this.inFlight.size < this.maxConcurrent && this.queue.length > 0) {
      this.start(this.queue.shift()!);
    }
  }

  private start(cwd: string): void {
    this.inFlight.add(cwd);
    const settle = (info: CheckoutInfo): void => {
      this.inFlight.delete(cwd);
      if (this.disposed) return;
      if (!this.discarded.delete(cwd)) {
        const previous = this.results.get(cwd);
        this.results.set(cwd, info);
        if (JSON.stringify(previous) !== JSON.stringify(info)) this.onChange();
      }
      // A folder can be requested again while its discarded read is still in flight.
      if (this.rerun.delete(cwd)) this.queue.push(cwd);
      this.pump();
    };
    let promise: Promise<CheckoutInfo>;
    try {
      promise = this.read(cwd);
    } catch {
      promise = Promise.resolve({ kind: "unavailable", cwd, reason: "failed" });
    }
    promise.then(settle, () => settle({ kind: "unavailable", cwd, reason: "failed" }));
  }
}
