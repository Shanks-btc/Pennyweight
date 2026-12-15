/** One payment decision at a time, so two concurrent calls cannot both pass the same remaining budget. */
export class Mutex {
  private tail: Promise<void> = Promise.resolve();
  async run<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((r) => (release = r));
    const prev = this.tail; this.tail = prev.then(() => next);
    await prev;
    try { return await fn(); } finally { release(); }
  }
}
