import type { QueryPlan } from '../ai/schemas';
import type { MediaResult } from '../integrations/MediaSearchProvider';
import { providerRegistry } from '../integrations/registry';
import { guardedProviderSearch } from './circuitBreaker';
import { dedupeMediaResults, normalizeTitle } from './candidateSearch';
import { recallItemsByContent, recallItemsByVector } from '../context/itemVectors';
import { toVectorLiteral } from '../context/embed';
import { batchEmbedItems, itemKey, scoreItems, type ScoredMediaResult } from './scoring';
import { timed, type Timings } from '../../lib/trace';
import { MEDIA_TYPES, type MediaType } from './queryPlan';

const MAX_PER_CATEGORY = 8;
const MAX_PER_FRANCHISE = 2;
const MIN_SCORE = { title: 0.15, vibe: 0.2 } as const;

const PROVIDER_NAME: Record<MediaType, string> = {
  movie: 'tmdb',
  tv: 'tmdb',
  music: 'itunes',
  book: 'openLibrary',
  game: 'rawg',
};

export interface CategoryResult {
  type: MediaType;
  items: ScoredMediaResult[];
}

export function baseTitle(title: string): string {
  let base = normalizeTitle(title);
  const cut = base.search(/(\bthe\b|\bpart\b|\bchapter\b|\bvolume\b|\bvol\b|\bseason\b|[0-9]+$)/);
  if (cut > 4) base = base.slice(0, cut);
  return base || normalizeTitle(title);
}

export function diversifyCategory(
  items: ScoredMediaResult[],
  intent: QueryPlan['intent']
): ScoredMediaResult[] {
  const minScore = MIN_SCORE[intent];
  const franchiseCounts = new Map<string, number>();
  const picked: ScoredMediaResult[] = [];

  for (const item of [...items].sort((a, b) => b.score - a.score)) {
    if (picked.length >= MAX_PER_CATEGORY) break;
    if (item.signals.suggested === 0 && item.score < minScore) continue;
    const franchise = baseTitle(item.title);
    const count = franchiseCounts.get(franchise) ?? 0;
    if (count >= MAX_PER_FRANCHISE) continue;
    franchiseCounts.set(franchise, count + 1);
    picked.push(item);
  }
  return picked;
}

export function interleaveCategories(categories: CategoryResult[]): ScoredMediaResult[] {
  const ordered = MEDIA_TYPES.map((type) => categories.find((c) => c.type === type)).filter(
    (c): c is CategoryResult => Boolean(c)
  );
  const interleaved: ScoredMediaResult[] = [];
  const maxLen = Math.max(0, ...ordered.map((c) => c.items.length));
  for (let round = 0; round < maxLen; round++) {
    const slice = ordered
      .map((c) => c.items[round])
      .filter((item): item is ScoredMediaResult => Boolean(item))
      .sort((a, b) => b.score - a.score);
    interleaved.push(...slice);
  }
  return interleaved;
}

export interface CategorySearchContext {
  query: string;
  plan: QueryPlan;
  queryEmbedding: number[] | null;
  literalByType: Map<MediaType, MediaResult[]>;
  suggestedByType: Map<MediaType, MediaResult[]>;
  suggestedKeys: Set<string>;
  timings?: Timings;
}

export async function searchCategory(
  type: MediaType,
  ctx: CategorySearchContext
): Promise<CategoryResult> {
  const recallMatches = ctx.queryEmbedding
    ? await timed(ctx.timings, `vector:${type}`, () =>
        recallItemsByVector(toVectorLiteral(ctx.queryEmbedding!), {
          mediaType: type,
          limit: 12,
          distanceThreshold: 0.9,
        })
      )
        .then((matches) => matches.map((m) => m.result))
        .catch(() => [] as MediaResult[])
    : ctx.plan.intent === 'vibe'
      ? await timed(ctx.timings, `content:${type}`, () =>
          recallItemsByContent(ctx.plan.description, type)
        ).catch(() => [] as MediaResult[])
      : [];

  const candidates = dedupeMediaResults([
    ...(ctx.suggestedByType.get(type) ?? []),
    ...(ctx.literalByType.get(type) ?? []),
    ...recallMatches,
  ]);

  const itemEmbeddings = await batchEmbedItems(candidates, ctx.timings);
  const scored = scoreItems(candidates, {
    query: ctx.query,
    plan: ctx.plan,
    queryEmbedding: ctx.queryEmbedding,
    suggestedKeys: ctx.suggestedKeys,
    itemEmbeddings,
  });

  return { type, items: diversifyCategory(scored, ctx.plan.intent) };
}

export async function fetchLiteralByType(
  query: string,
  timings?: Timings
): Promise<Map<MediaType, MediaResult[]>> {
  const byType = new Map<MediaType, MediaResult[]>();
  for (const type of MEDIA_TYPES) byType.set(type, []);

  const tmdb = providerRegistry.get('tmdb');
  const tmdbPromise = tmdb
    ? timed(timings, 'provider:tmdb', () => guardedProviderSearch('tmdb', tmdb, query)).catch(
        () => [] as MediaResult[]
      )
    : Promise.resolve([] as MediaResult[]);

  const otherPromises = (['music', 'book', 'game'] as MediaType[]).map(async (type) => {
    const name = PROVIDER_NAME[type];
    const provider = providerRegistry.get(name);
    if (!provider) return { type, results: [] as MediaResult[] };
    const results = await timed(timings, `provider:${name}`, () =>
      guardedProviderSearch(name, provider, query)
    ).catch(() => [] as MediaResult[]);
    return { type, results };
  });

  const [tmdbResults, ...others] = await Promise.all([tmdbPromise, ...otherPromises]);
  for (const item of tmdbResults) {
    if (item.type === 'movie' || item.type === 'tv') {
      byType.get(item.type)!.push(item);
    }
  }
  for (const { type, results } of others) {
    byType.get(type)!.push(...results.filter((r) => r.type === type));
  }
  return byType;
}

export async function fetchLiteralForType(
  type: MediaType,
  query: string,
  timings?: Timings
): Promise<MediaResult[]> {
  const name = PROVIDER_NAME[type];
  const provider = providerRegistry.get(name);
  if (!provider) return [];
  const results = await timed(timings, `provider:${name}`, () =>
    guardedProviderSearch(name, provider, query)
  ).catch(() => [] as MediaResult[]);
  return results.filter((r) => r.type === type);
}

export function groupSuggestedByType(
  items: MediaResult[]
): Map<MediaType, MediaResult[]> {
  const byType = new Map<MediaType, MediaResult[]>();
  for (const type of MEDIA_TYPES) byType.set(type, []);
  for (const item of items) {
    if (MEDIA_TYPES.includes(item.type as MediaType)) {
      byType.get(item.type as MediaType)!.push(item);
    }
  }
  return byType;
}

export function flattenCategories(categories: CategoryResult[]): ScoredMediaResult[] {
  return interleaveCategories(categories);
}

export function resultKeys(items: MediaResult[]): Set<string> {
  return new Set(items.map(itemKey));
}
