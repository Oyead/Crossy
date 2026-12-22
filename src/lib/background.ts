import { waitUntil } from '@vercel/functions';

export function runAfter(work: () => Promise<unknown> | unknown): void {
  try {
    waitUntil(
      Promise.resolve()
        .then(work)
        .catch((error) => {
          console.error('[background] task failed:', error);
        })
    );
  } catch (error) {
    console.error('[background] waitUntil unavailable:', error);
    Promise.resolve()
      .then(work)
      .catch((err) => console.error('[background] task failed:', err));
  }
}
