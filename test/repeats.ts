import type { Job, Probe } from '../src/job.ts';

/** A copy of a job that failed, which the app puts into the queue to try it again. */
export interface Repeat {
  readonly job: Job;
  readonly delaySeconds: number | undefined;
}

/** A queue that keeps the repeats to itself. Everything else goes to the real one. */
export function catchRepeats<T extends Job | Probe>(queue: Queue<T>, repeats: Repeat[]): Queue<T> {
  return {
    metrics: () => queue.metrics(),
    sendBatch: (messages, options) => queue.sendBatch(messages, options),
    send: async (message, options) => {
      if (!('failures' in message)) {
        return await queue.send(message, options);
      }
      repeats.push({ job: message, delaySeconds: options?.delaySeconds });
      return {} as QueueSendResponse;
    },
  };
}
