import type { QueryPlan } from '../ai/schemas';
import type { MediaResult } from '../integrations/MediaSearchProvider';
import { getCachedJson, setCachedJson, normalizeQuery, CACHE_VERSION, CACHE_TTL } from '../../lib/cache';
import { embedText } from '../context/embed';
import { planQuery } from './queryPlan';
import { lookupSuggestedForType } from './directLookup';
import {
  fetchLiteralByType,
  fetchLiteralForType,
  searchCategory,
  interleaveCategories,
  type CategoryResult,
} from './categorySearch';
import { timed, type Timings } from '../../lib/trace';
import { MEDIA_TYPES, type MediaType } from './queryPlan';
import { normalizeTitle } from './candidateSearch';

const RESULT_CACHE_TTL = CACHE_TTL;
const PARTIAL_RESULT_CACHE_TTL = 60;
const LOOKUP_DEADLINE_MS = 9000;

export interface SearchCallbacks {
  onPlan?: (plan: QueryPlan, cached: boolean) => void;
  onCategory?: (category: CategoryResult) => void;
}

export interface SearchOutcome {
  plan: QueryPlan;
  categories: CategoryResult[];
  results: ReturnType<typeof interleaveCategories>;
  cached: boolean;
}

function resultCacheKey(query: string): string {
  return `${CACHE_VERSION}:v2:search:${normalizeQuery(query)}`;
}

function isFallbackPlan(query: string, plan: QueryPlan): boolean {
  return (
    plan.description === query &&
    MEDIA_TYPES.every((type) => (plan.suggestions[type]?.length ?? 0) === 0)
  );
}

function withDeadline<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      }
    );
  });
}

export async function runSearch(
  query: string,
  callbacks: SearchCallbacks = {},
  timings?: Timings
): Promise<SearchOutcome> {
  const cacheKey = resultCacheKey(query);
  const cached = await timed(timings, 'cache:checks', () =>
    getCachedJson<{ plan: QueryPlan; categories: CategoryResult[] }>(cacheKey)
  );
  if (cached?.plan && Array.isArray(cached.categories)) {
    callbacks.onPlan?.(cached.plan, true);
    for (const category of cached.categories) callbacks.onCategory?.(category);
    return {
      plan: cached.plan,
      categories: cached.categories,
      results: interleaveCategories(cached.categories),
      cached: true,
    };
  }

  const { plan, cached: planCached } = await planQuery(query, timings);
  callbacks.onPlan?.(plan, planCached);

  const fallback = isFallbackPlan(query, plan);
  const wantLiteral = plan.intent === 'title' || fallback;

  const queryEmbeddingPromise = timed(timings, 'embed:query', () =>
    embedText(plan.description, 'query')
  ).catch(() => null);

  const categories = await Promise.all(
    MEDIA_TYPES.map((type) =>
      (async () => {
        const [literal, suggested, queryEmbedding] = await Promise.all([
          wantLiteral
            ? fetchLiteralForType(type, query, timings)
            : Promise.resolve([] as MediaResult[]),
          withDeadline(
            lookupSuggestedForType(type, plan.suggestions[type] ?? [], timings),
            LOOKUP_DEADLINE_MS,
            { items: [], suggestedKeys: new Set<string>() }
          ),
          queryEmbeddingPromise,
        ]);

        const ctx = {
          query,
          plan,
          queryEmbedding,
          literalByType: new Map([[type, literal]]),
          suggestedByType: new Map([[type, suggested.items]]),
          suggestedKeys: suggested.suggestedKeys,
          timings,
        };
        return searchCategory(type, ctx);
      })().then((category) => {
        callbacks.onCategory?.(category);
        return category;
      })
    )
  );

  const ttl = fallback ? PARTIAL_RESULT_CACHE_TTL : RESULT_CACHE_TTL;
  await setCachedJson(cacheKey, { plan, categories }, ttl);

  return {
    plan,
    categories,
    results: interleaveCategories(categories),
    cached: false,
  };
}

export async function fastTitlePreview(
  query: string,
  timings?: Timings
): Promise<ReturnType<typeof interleaveCategories>> {
  const literalByType = await withDeadline(
    fetchLiteralByType(query, timings),
    1500,
    new Map(MEDIA_TYPES.map((type) => [type, []]))
  );
  const items = MEDIA_TYPES.flatMap((type) => literalByType.get(type) ?? []);
  const key = normalizeTitle(query);
  const exact = items.filter((item) => normalizeTitle(item.title) === key);
  const rest = items.filter((item) => normalizeTitle(item.title) !== key);
  return [...exact, ...rest].slice(0, 20).map((item) => ({
    ...item,
    score: 0,
    signals: { semantic: 0, literal: 0, suggested: 0, quality: 0 },
  }));
}
