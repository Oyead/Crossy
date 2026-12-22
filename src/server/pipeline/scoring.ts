import type { QueryPlan } from '../ai/schemas';
import type { MediaResult } from '../integrations/MediaSearchProvider';
import { normalizeTitle } from './candidateSearch';
import { embedText } from '../context/embed';
import { timed, type Timings } from '../../lib/trace';

export interface ScoredSignals {
  semantic: number;
  literal: number;
  suggested: number;
  quality: number;
}

export const WEIGHTS = {
  title: { semantic: 0.35, literal: 0.45, suggested: 0.1, quality: 0.1 },
  vibe: { semantic: 0.6, literal: 0.05, suggested: 0.25, quality: 0.1 },
} as const;

export interface ScoredMediaResult extends MediaResult {
  score: number;
  signals: ScoredSignals;
  reason?: string;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function scoreItem(signals: ScoredSignals, intent: QueryPlan['intent']): number {
  const w = WEIGHTS[intent];
  return (
    w.semantic * signals.semantic +
    w.literal * signals.literal +
    w.suggested * signals.suggested +
    w.quality * signals.quality
  );
}

export function itemKey(item: MediaResult): string {
  return `${item.provider}:${normalizeTitle(item.title)}`;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => {
      if (typeof entry === 'string') return entry;
      if (entry && typeof entry === 'object' && typeof (entry as any).name === 'string') {
        return (entry as any).name as string;
      }
      return null;
    })
    .filter((entry): entry is string => Boolean(entry));
}

export function buildItemEmbeddingText(item: MediaResult): string {
  const year = typeof item.releaseDate === 'string' ? item.releaseDate.slice(0, 4) : '';
  const genres = stringArray(item.genres);
  const creators = stringArray(item.creators);
  const parts = [
    item.title ? `Title: ${item.title}` : '',
    item.description ? `Description: ${item.description}` : '',
    genres.length > 0 ? `Genres: ${genres.join(', ')}` : '',
    creators.length > 0 ? `Creators: ${creators.join(', ')}` : '',
    year ? `Year: ${year}` : '',
    item.type ? `Medium: ${item.type}` : '',
  ].filter(Boolean);
  return parts.join('. ').replace(/\s+/g, ' ').trim().slice(0, 6000);
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((token) => token.length > 2)
  );
}

export function literalSignal(query: string, item: MediaResult): number {
  const key = normalizeTitle(query);
  const title = normalizeTitle(item.title ?? '');
  if (key && title) {
    if (title === key) return 1;
    if (title.startsWith(key) || key.startsWith(title)) return 0.75;
    if (title.includes(key) || key.includes(title)) return 0.5;
  }

  const queryTokens = Array.from(tokenize(query));
  if (queryTokens.length === 0) return 0;
  const itemText = [
    item.title ?? '',
    item.description ?? '',
    ...stringArray(item.genres),
    ...stringArray(item.creators),
  ].join(' ');
  const itemTokens = tokenize(itemText);
  let overlap = 0;
  for (const token of queryTokens) {
    if (itemTokens.has(token)) overlap++;
  }
  return clamp01((overlap / queryTokens.length) * 0.5);
}

export function lexicalSemanticSignal(description: string, item: MediaResult): number {
  const queryTokens = Array.from(tokenize(description));
  if (queryTokens.length === 0) return 0;
  const itemText = [
    item.title ?? '',
    item.description ?? '',
    ...stringArray(item.genres),
    ...stringArray(item.creators),
    typeof item.releaseDate === 'string' ? item.releaseDate.slice(0, 4) : '',
    item.type ?? '',
  ].join(' ');
  const itemTokens = tokenize(itemText);
  let overlap = 0;
  for (const token of queryTokens) {
    if (itemTokens.has(token)) overlap++;
  }
  const jaccard = overlap / (queryTokens.length + itemTokens.size - overlap || 1);
  return clamp01(jaccard * 2.5);
}

export function qualitySignal(item: MediaResult): number {
  const rating = typeof item.rating === 'number' ? clamp01(item.rating / 10) : 0.25;
  return clamp01(rating + (item.coverImage ? 0.05 : 0));
}

const EMBED_CONCURRENCY = 4;
const GLOBAL_EMBED_LIMIT = 8;
let activeEmbeds = 0;
const embedWaiters: Array<() => void> = [];

async function acquireEmbedSlot(): Promise<void> {
  if (activeEmbeds < GLOBAL_EMBED_LIMIT) {
    activeEmbeds++;
    return;
  }
  await new Promise<void>((resolve) => embedWaiters.push(resolve));
  activeEmbeds++;
}

function releaseEmbedSlot(): void {
  activeEmbeds--;
  const next = embedWaiters.shift();
  if (next) next();
}

export async function batchEmbedItems(
  items: MediaResult[],
  timings?: Timings
): Promise<Map<string, number[] | null>> {
  const uniqueTexts = new Map<string, string>();
  for (const item of items) {
    const text = buildItemEmbeddingText(item);
    if (text) uniqueTexts.set(itemKey(item), text);
  }

  const entries = Array.from(uniqueTexts.entries());
  const embeddings = new Map<string, number[] | null>();
  let cursor = 0;

  const worker = async () => {
    while (cursor < entries.length) {
      const [key, text] = entries[cursor++];
      await acquireEmbedSlot();
      try {
        const vector = await embedText(text, 'document');
        embeddings.set(key, vector);
      } finally {
        releaseEmbedSlot();
      }
    }
  };

  await timed(timings, 'embed:items', () =>
    Promise.all(
      Array.from({ length: Math.min(EMBED_CONCURRENCY, entries.length) }, () => worker())
    )
  );
  return embeddings;
}

export interface ScoreContext {
  query: string;
  plan: QueryPlan;
  queryEmbedding: number[] | null;
  suggestedKeys: Set<string>;
  itemEmbeddings: Map<string, number[] | null>;
}

export function scoreItems(items: MediaResult[], ctx: ScoreContext): ScoredMediaResult[] {
  return items.map((item) => {
    const key = itemKey(item);
    const itemEmbedding = ctx.itemEmbeddings.get(key) ?? null;
    const semantic =
      ctx.queryEmbedding && itemEmbedding
        ? clamp01(cosineSimilarity(ctx.queryEmbedding, itemEmbedding))
        : lexicalSemanticSignal(ctx.plan.description, item);
    const signals: ScoredSignals = {
      semantic,
      literal: literalSignal(ctx.query, item),
      suggested: ctx.suggestedKeys.has(key) ? 1 : 0,
      quality: qualitySignal(item),
    };
    const score = scoreItem(signals, ctx.plan.intent);
    return { ...item, score, signals };
  });
}
