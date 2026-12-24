// Bounded-concurrency map with a pacing delay between task starts. Used by the
// messaging scheduler so a fan-out to thousands of members neither serializes
// (hours) nor bursts past Twilio's toll-free throughput (~3 msg/s before
// queueing/30xxx errors). Errors in one task never abort the batch — a failed
// send to one member must not stop the rest.

export async function mapPooled<T>(
  items: T[],
  fn: (item: T) => Promise<void>,
  opts: { concurrency: number; delayMs: number },
): Promise<void> {
  const concurrency = Math.max(1, opts.concurrency);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++];
      try {
        await fn(item);
      } catch (e) {
        console.error('pooled task failed', e);
      }
      if (opts.delayMs > 0 && next < items.length) await sleep(opts.delayMs);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
