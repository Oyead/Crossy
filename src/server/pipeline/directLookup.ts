import type { QueryPlan } from '../ai/schemas';
import type { MediaResult } from '../integrations/MediaSearchProvider';
import { providerRegistry } from '../integrations/registry';
import { guardedProviderSearch } from './circuitBreaker';
import { normalizeTitle } from './candidateSearch';
import { getCachedJson, setCachedJson, CACHE_VERSION } from '../../lib/cache';
import { timed, type Timings } from '../../lib/trace';
import { MEDIA_TYPES, type MediaType } from './queryPlan';

const LOOKUP_CACHE_TTL = 24 * 60 * 60;
const LOOKUP_MISS_TTL = 5 * 60;
const ITUNES_MAX_PER_MINUTE = 18;

const PROVIDER_NAME: Record<MediaType, string> = {
  movie: 'tmdb',
  tv: 'tmdb',
  music: 'itunes',
  book: 'openLibrary',
  game: 'rawg',
};

class Semaphore {
  private active = 0;
  private queue: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve) => this.queue.push(resolve));
    this.active++;
  }

  release(): void {
    this.active--;
    const next = this.queue.shift();
    if (next) next();
  }
}

const globalLimit = new Semaphore(8);
const providerLimits: Record<string, Semaphore> = {
  tmdb: new Semaphore(4),
  itunes: new Semaphore(2),
  openlibrary: new Semaphore(4),
  rawg: new Semaphore(4),
};

async function itunesWithinBudget(): Promise<boolean> {
  try {
    const { redis } = await import('../../lib/redis');
    const minute = Math.floor(Date.now() / 60_000);
    const key = `${CACHE_VERSION}:lookup:ratelimit:itunes:${minute}`;
    const count = await redis.incr(key);
    if (count === 1) await redis.expire(key, 65);
    return count <= ITUNES_MAX_PER_MINUTE;
  } catch {
    return true;
  }
}

function lookupCacheKey(type: MediaType, title: string): string {
  return `${CACHE_VERSION}:lookup:${type}:${normalizeTitle(title)}`;
}

function pickBestMatch(
  results: MediaResult[],
  title: string,
  type: MediaType
): MediaResult | null {
  const key = normalizeTitle(title);
  if (!key) return null;
  const sameType = results.filter((r) => r.type === type);
  const pool = sameType.length > 0 ? sameType : results;
  const exact = pool.find((r) => normalizeTitle(r.title) === key);
  if (exact) return exact;
  return (
    pool.find((r) => {
      const candidate = normalizeTitle(r.title);
      return (
        candidate.length > 0 &&
        (candidate.includes(key) || key.includes(candidate))
      );
    }) ?? null
  );
}

async function lookupOne(
  type: MediaType,
  title: string,
  timings?: Timings
): Promise<MediaResult | null> {
  const cacheKey = lookupCacheKey(type, title);
  const cached = await getCachedJson<{ found: boolean; item?: MediaResult }>(cacheKey);
  if (cached) return cached.found ? (cached.item ?? null) : null;

  const providerName = PROVIDER_NAME[type];
  const provider = providerRegistry.get(providerName);
  if (!provider) return null;

  await globalLimit.acquire();
  const providerLimit = providerLimits[providerName.toLowerCase()] ?? providerLimits.openlibrary;
  await providerLimit.acquire();
  try {
    if (providerName === 'itunes' && !(await itunesWithinBudget())) {
      return null;
    }
    const results = await timed(timings, 'lookup:provider', () =>
      guardedProviderSearch(providerName, provider, title)
    );
    const best = pickBestMatch(results, title, type);
    await setCachedJson(
      cacheKey,
      best ? { found: true, item: best } : { found: false },
      best ? LOOKUP_CACHE_TTL : LOOKUP_MISS_TTL
    );
    return best;
  } finally {
    providerLimit.release();
    globalLimit.release();
  }
}

export interface SuggestedLookupResult {
  items: MediaResult[];
  suggestedKeys: Set<string>;
}

export async function lookupSuggestedForType(
  type: MediaType,
  titles: string[],
  timings?: Timings
): Promise<SuggestedLookupResult> {
  const resolved = await timed(timings, 'lookup:all', () =>
    Promise.all(titles.map((title) => lookupOne(type, title, timings)))
  );

  const items: MediaResult[] = [];
  const suggestedKeys = new Set<string>();
  for (const item of resolved) {
    if (!item) continue;
    items.push(item);
    suggestedKeys.add(`${item.provider}:${normalizeTitle(item.title)}`);
  }
  return { items, suggestedKeys };
}

export async function lookupSuggestedTitles(
  plan: QueryPlan,
  timings?: Timings
): Promise<SuggestedLookupResult> {
  const tasks: Array<{ type: MediaType; title: string }> = [];
  for (const type of MEDIA_TYPES) {
    for (const title of plan.suggestions[type] ?? []) {
      tasks.push({ type, title });
    }
  }

  const resolved = await timed(timings, 'lookup:all', () =>
    Promise.all(
      tasks.map(async ({ type, title }) => {
        return lookupOne(type, title, timings);
      })
    )
  );

  const items: MediaResult[] = [];
  const suggestedKeys = new Set<string>();
  for (const item of resolved) {
    if (!item) continue;
    items.push(item);
    suggestedKeys.add(`${item.provider}:${normalizeTitle(item.title)}`);
  }
  return { items, suggestedKeys };
}
