export interface Timings {
  time<T>(name: string, fn: () => Promise<T> | T): Promise<T>;
  toHeader(): string;
}

export function createTimings(): Timings {
  const spans: Record<string, number> = {};
  let labelSeq = 0;

  return {
    async time<T>(name: string, fn: () => Promise<T> | T): Promise<T> {
      const start = performance.now();
      const label = `[search] ${name}#${++labelSeq}`;
      console.time(label);
      try {
        return await fn();
      } finally {
        const ms = Math.round(performance.now() - start);
        spans[name] = (spans[name] ?? 0) + ms;
        console.timeEnd(label);
      }
    },
    toHeader(): string {
      return Object.entries(spans)
        .map(([name, ms]) => `${name};dur=${ms}`)
        .join(', ');
    },
  };
}

export function timed<T>(
  timings: Timings | undefined,
  name: string,
  fn: () => Promise<T>
): Promise<T> {
  return timings ? timings.time(name, fn) : fn();
}
