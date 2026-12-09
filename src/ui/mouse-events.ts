export type SgrMouseDataListener = (chunk: string) => void;

interface StdinSubscription {
  listeners: Set<SgrMouseDataListener>;
  onData: (raw: Buffer | string) => void;
}

const subscriptions = new WeakMap<NodeJS.EventEmitter, StdinSubscription>();

/**
 * Subscribe to `stdin` data chunks containing ESC (`0x1b`), sharing a single
 * underlying `data` listener per `stdin` stream and skipping non-ESC buffers
 * before UTF-8 decoding.
 */
export function subscribeSgrMouse(
  stdin: NodeJS.EventEmitter | undefined,
  listener: SgrMouseDataListener,
): () => void {
  if (!stdin) {
    return () => {};
  }

  let entry = subscriptions.get(stdin);
  if (!entry) {
    const listeners = new Set<SgrMouseDataListener>();
    const onData = (raw: Buffer | string) => {
      if (typeof raw === "string") {
        if (!raw.includes("\u001b")) {
          return;
        }
      } else if (!raw.includes(0x1b)) {
        return;
      }
      const chunk = typeof raw === "string" ? raw : raw.toString("utf8");
      for (const fn of listeners) {
        fn(chunk);
      }
    };
    entry = { listeners, onData };
    subscriptions.set(stdin, entry);
    stdin.on("data", onData);
  }

  entry.listeners.add(listener);

  return () => {
    const current = subscriptions.get(stdin);
    if (!current || !current.listeners.delete(listener)) {
      return;
    }
    if (current.listeners.size === 0) {
      stdin.off("data", current.onData);
      subscriptions.delete(stdin);
    }
  };
}
