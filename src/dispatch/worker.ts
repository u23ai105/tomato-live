import { setTimeout as sleep } from 'node:timers/promises';

// Each attempt handles at most one leased job. False means no due work.
// Stop claiming jobs on shutdown, allowing an in-flight transaction to finish.
export async function runWorker(
  processNext: () => Promise<boolean>,
  signal: AbortSignal,
  reportFailure: (error: unknown) => void,
) {
  let failures = 0;
  while (!signal.aborted) {
    let delay = 200;
    try {
      const processed = await processNext();
      failures = 0;
      if (processed) continue;
    } catch (error) {
      reportFailure(error);
      failures = Math.min(5, failures + 1);
      delay = Math.min(5000, 200 * 2 ** failures);
    }
    try {
      await sleep(delay, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
}
