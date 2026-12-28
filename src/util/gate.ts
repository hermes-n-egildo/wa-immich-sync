/**
 * One-shot async gate: callers block on wait() until open() is called.
 * Used to hold message processing until the group whitelist is resolved —
 * WhatsApp can deliver the initial history batch milliseconds after connect,
 * before groupFetchAllParticipating() returns (whitelist race).
 */
export interface Gate {
  open(): void;
  wait(signal?: AbortSignal): Promise<void>;
  readonly isOpen: boolean;
}

export function createGate(): Gate {
  let opened = false;
  const waiting = new Set<() => void>();

  return {
    open(): void {
      opened = true;
      for (const release of waiting) release();
    },
    wait(signal?: AbortSignal): Promise<void> {
      if (signal?.aborted) return Promise.reject(signal.reason);
      if (opened) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const clean = () => {
          waiting.delete(release);
          signal?.removeEventListener('abort', abort);
        };
        const release = () => { clean(); resolve(); };
        const abort = () => { clean(); reject(signal!.reason); };
        waiting.add(release);
        signal?.addEventListener('abort', abort, { once: true });
      });
    },
    get isOpen(): boolean {
      return opened;
    },
  };
}
