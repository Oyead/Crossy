import prisma from "@/server/db/prisma";
import { Prisma } from "@prisma/client";
import type { MediaResult } from "../integrations/MediaSearchProvider";
import {
  EMBEDDING_DIMS,
  EMBEDDING_VERSION,
  embedText,
  parseVectorLiteral,
  toVectorLiteral,
} from "./embed";
import { hasEmbeddedMedia } from "./embeddingAvailability";
import { timed, type Timings } from "../../lib/trace";

const ITEM_RECALL_LIMIT = 16;
const ITEM_SIMILARITY_DISTANCE_THRESHOLD = 0.82;
const TASTE_FAVORITE_LIMIT = 50;
const BACKFILL_BATCH_SIZE = 10;
const BACKFILL_THROTTLE_MS = 5 * 60 * 1000;

const embeddingInFlight = new Set<string>();
let lastBackfillAt = 0;

export interface EmbeddedMediaRow {
  id: string;
  externalId: string;
  title: string;
  mediaType: string;
  sourceApi: string;
  posterUrl: string | null;
  metadata: unknown;
}

export function mediaRowToResult(m: EmbeddedMediaRow): MediaResult {
  const md = (m.metadata ?? {}) as Record<string, unknown>;
  return {
    id: m.externalId,
    title: m.title,
    type: m.mediaType as MediaResult["type"],
    provider: m.sourceApi,
    coverImage: m.posterUrl ?? undefined,
    description:
      typeof md.overview === "string"
        ? md.overview
        : typeof md.description === "string"
          ? md.description
          : undefined,
    rating: typeof md.rating === "number" ? md.rating : undefined,
    releaseDate: typeof md.releaseDate === "string" ? md.releaseDate : undefined,
    genres: Array.isArray(md.genres)
      ? (md.genres as string[])
      : Array.isArray(md.subjects)
        ? (md.subjects as string[])
        : Array.isArray(md.tags)
          ? (md.tags as string[])
          : undefined,
  };
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim()));
}

export function buildItemEmbeddingText(media: {
  title: string;
  mediaType: string;
  metadata?: unknown;
}): string {
  const md = (media.metadata ?? {}) as Record<string, unknown>;
  const overview =
    typeof md.overview === "string" && md.overview.trim()
      ? md.overview
      : typeof md.description === "string" && md.description.trim()
        ? md.description
        : "";
  const genres =
    stringArray(md.genres).length > 0
      ? stringArray(md.genres)
      : stringArray(md.subjects).length > 0
        ? stringArray(md.subjects)
        : stringArray(md.tags);
  const themes =
    stringArray(md.themes).length > 0
      ? stringArray(md.themes)
      : stringArray(md.moods);
  const creators = stringArray(md.creators);

  if (!overview && genres.length === 0 && themes.length === 0 && creators.length === 0) {
    return "";
  }

  return [
    overview ? `Description: ${overview}` : "",
    genres.length > 0 ? `Genres and themes: ${genres.join(", ")}` : "",
    themes.length > 0 ? `Moods and themes: ${themes.join(", ")}` : "",
    creators.length > 0 ? `Creators: ${creators.join(", ")}` : "",
    media.mediaType !== "unknown" ? `Medium: ${media.mediaType}` : "",
  ]
    .filter(Boolean)
    .join(". ")
    .replace(/\s+/g, " ")
    .trim();
}

async function hasEmbedding(mediaId: string): Promise<boolean> {
  const rows = await prisma.$queryRaw<Array<{ ok: number }>>`
    SELECT 1 AS ok FROM "Media"
    WHERE id = ${mediaId}
      AND embedding IS NOT NULL
      AND "embeddingVersion" = ${EMBEDDING_VERSION}
    LIMIT 1
  `;
  return rows.length > 0;
}

/**
 * Lazily embeds a Media row's description into pgvector so it becomes
 * searchable in the same space as user queries and taste vectors.
 * Safe to call repeatedly; concurrent calls for the same row are coalesced.
 */
export async function ensureMediaEmbedding(media: {
  id: string;
  title: string;
  mediaType: string;
  metadata?: unknown;
}): Promise<void> {
  if (!media?.id || embeddingInFlight.has(media.id)) return;
  embeddingInFlight.add(media.id);
  try {
    if (await hasEmbedding(media.id)) return;
    const text = buildItemEmbeddingText(media);
    if (!text) return;
    const embedding = await embedText(text, "document");
    if (!embedding || embedding.length !== EMBEDDING_DIMS) return;
    await prisma.$executeRaw`
      UPDATE "Media"
      SET embedding = ${toVectorLiteral(embedding)}::vector,
          "embeddingVersion" = ${EMBEDDING_VERSION}
      WHERE id = ${media.id}
    `;
  } catch (error) {
    console.error("[itemVectors] ensureMediaEmbedding failed:", error);
  } finally {
    embeddingInFlight.delete(media.id);
  }
}

/**
 * Self-healing backfill: embeds older Media rows that were persisted before
 * embeddings existed, or that failed to embed transiently. Throttled.
 */
export function backfillUnembeddedMediaAsync(): void {
  const now = Date.now();
  if (now - lastBackfillAt < BACKFILL_THROTTLE_MS) return;
  lastBackfillAt = now;

  void (async () => {
    try {
      const rows = await prisma.$queryRaw<EmbeddedMediaRow[]>`
        SELECT id, "externalId", title, "mediaType", "sourceApi", "posterUrl", metadata
        FROM "Media"
        WHERE embedding IS NULL OR "embeddingVersion" IS DISTINCT FROM ${EMBEDDING_VERSION}
        ORDER BY "updatedAt" DESC
        LIMIT ${BACKFILL_BATCH_SIZE}
      `;
      for (const row of rows) {
        await ensureMediaEmbedding(row);
      }
      if (rows.length > 0) {
        console.log(`[itemVectors] Backfilled ${rows.length} item embeddings`);
      }
    } catch (error) {
      console.error("[itemVectors] Backfill failed:", error);
    }
  })();
}

interface VectorRecallOptions {
  limit?: number;
  excludeKeys?: Set<string>;
  distanceThreshold?: number;
  mediaType?: string;
}

export async function recallItemsByVector(
  vectorLiteral: string,
  options: VectorRecallOptions = {}
): Promise<Array<{ result: MediaResult; distance: number }>> {
  const limit = options.limit ?? ITEM_RECALL_LIMIT;
  const threshold = options.distanceThreshold ?? ITEM_SIMILARITY_DISTANCE_THRESHOLD;
  const rows = await prisma.$queryRaw<
    Array<EmbeddedMediaRow & { distance: number }>
  >`
    SELECT id, "externalId", title, "mediaType", "sourceApi", "posterUrl", metadata,
           embedding <=> ${vectorLiteral}::vector AS distance
    FROM "Media"
    WHERE embedding IS NOT NULL
      AND "embeddingVersion" = ${EMBEDDING_VERSION}
      ${options.mediaType ? Prisma.sql`AND "mediaType" = ${options.mediaType}` : Prisma.empty}
    ORDER BY embedding <=> ${vectorLiteral}::vector
    LIMIT ${limit * 3}
  `;
  return rows
    .filter((row) => Number(row.distance) <= threshold)
    .filter(
      (row) =>
        !options.excludeKeys ||
        !options.excludeKeys.has(`${row.sourceApi}:${row.externalId}`)
    )
    .slice(0, limit)
    .map((row) => ({ result: mediaRowToResult(row), distance: Number(row.distance) }));
}

const CONTENT_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'about', 'like', 'into',
  'your', 'you', 'are', 'was', 'were', 'has', 'have', 'not', 'but', 'all', 'can',
  'its', 'their', 'them', 'some', 'more', 'very', 'just', 'feel', 'feels', 'feeling',
  'want', 'looking', 'something', 'media', 'movie', 'movies', 'show', 'shows',
  'music', 'song', 'songs', 'book', 'books', 'game', 'games', 'vibe', 'vibes',
]);

function contentTokens(text: string): string[] {
  return Array.from(
    new Set(
      text
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((token) => token.length > 2 && !CONTENT_STOPWORDS.has(token))
    )
  );
}

function contentTextOf(md: Record<string, unknown>): string {
  return [
    typeof md.overview === 'string' ? md.overview : '',
    typeof md.description === 'string' ? md.description : '',
    ...stringArray(md.genres),
    ...stringArray(md.subjects),
    ...stringArray(md.tags),
    ...stringArray(md.themes),
    ...stringArray(md.moods),
    ...stringArray(md.creators),
  ]
    .join(' ')
    .toLowerCase();
}

/**
 * Lexical recall over stored item descriptions, genres, themes, and moods —
 * deliberately excluding titles — for when embeddings are unavailable.
 */
export async function recallItemsByContent(
  description: string,
  mediaType: string,
  limit = 12
): Promise<MediaResult[]> {
  const tokens = contentTokens(description).slice(0, 8);
  if (tokens.length === 0) return [];
  try {
    const patterns = tokens.map((token) => `%${token}%`);
    const rows = await prisma.$queryRaw<EmbeddedMediaRow[]>`
      SELECT id, "externalId", title, "mediaType", "sourceApi", "posterUrl", metadata
      FROM "Media"
      WHERE "mediaType" = ${mediaType}
        AND metadata::text ILIKE ANY(ARRAY[${Prisma.join(patterns)}]::text[])
      ORDER BY "updatedAt" DESC
      LIMIT 80
    `;
    const scored = rows
      .map((row) => {
        const content = contentTextOf((row.metadata ?? {}) as Record<string, unknown>);
        const overlap = tokens.filter((token) => content.includes(token)).length;
        return { row, overlap };
      })
      .filter((entry) => entry.overlap > 0)
      .sort((a, b) => b.overlap - a.overlap)
      .slice(0, limit);
    return scored.map(({ row }) => mediaRowToResult(row));
  } catch (error) {
    console.error('[itemVectors] recallItemsByContent failed:', error);
    return [];
  }
}

/** True cross-medium semantic search over item descriptions. */
export async function recallItemsByQuery(
  query: string,
  timings?: Timings,
  embeddingPromise?: Promise<number[] | null>
): Promise<MediaResult[]> {
  try {
    if (!(await hasEmbeddedMedia())) return [];
    const embedding = await (embeddingPromise ??
      timed(timings, 'embed', () => embedText(query, "query")));
    if (!embedding || embedding.length !== EMBEDDING_DIMS) return [];
    const matches = await recallItemsByVector(toVectorLiteral(embedding));
    if (matches.length > 0) {
      console.log(`[itemVectors] Query recall hit ${matches.length} items by description similarity`);
    }
    return matches.map((m) => m.result);
  } catch (error) {
    console.error("[itemVectors] recallItemsByQuery failed:", error);
    return [];
  }
}

function meanVectors(vectors: number[][]): number[] | null {
  if (vectors.length === 0) return null;
  const dims = vectors[0].length;
  const sum = new Array<number>(dims).fill(0);
  for (const v of vectors) {
    if (v.length !== dims) continue;
    for (let i = 0; i < dims; i++) sum[i] += v[i];
  }
  const n = vectors.length;
  return sum.map((s) => s / n);
}

export interface TasteProfile {
  tasteVector: number[] | null;
  favoriteTitles: string[];
  favoriteCount: number;
}

/**
 * The user profile from the recommendation essay:
 * the centroid of everything the user explicitly loved.
 */
export async function getTasteProfile(userId: string): Promise<TasteProfile> {
  try {
    const favorites = await prisma.favorite.findMany({
      where: { userId },
      select: {
        mediaId: true,
        media: { select: { title: true } },
      },
      take: TASTE_FAVORITE_LIMIT,
      orderBy: { createdAt: "desc" },
    });
    if (favorites.length === 0) {
      return { tasteVector: null, favoriteTitles: [], favoriteCount: 0 };
    }

    const vectors: number[][] = [];
    const titles: string[] = [];
    for (const fav of favorites) {
      if (fav.media?.title) titles.push(fav.media.title);
    }

    const mediaIds = favorites.map((f) => f.mediaId);
    const rows = await prisma.$queryRaw<Array<{ id: string; embedding: string }>>`
      SELECT id, embedding::text AS embedding
      FROM "Media"
      WHERE id IN (${Prisma.join(mediaIds)})
        AND embedding IS NOT NULL
        AND "embeddingVersion" = ${EMBEDDING_VERSION}
    `;
    for (const row of rows) {
      vectors.push(parseVectorLiteral(row.embedding));
    }

    return {
      tasteVector: meanVectors(vectors),
      favoriteTitles: titles.slice(0, 3),
      favoriteCount: favorites.length,
    };
  } catch (error) {
    console.error("[itemVectors] getTasteProfile failed:", error);
    return { tasteVector: null, favoriteTitles: [], favoriteCount: 0 };
  }
}

export interface ForYouPick {
  result: MediaResult;
  reason: string;
}

/** Content-based "For You" recommendations via nearest neighbors of the taste vector. */
export async function recallForYou(userId: string, limit = 8): Promise<ForYouPick[]> {
  try {
    const profile = await getTasteProfile(userId);
    if (!profile.tasteVector) return [];

    const favorites = await prisma.favorite.findMany({
      where: { userId },
      select: { media: { select: { sourceApi: true, externalId: true } } },
      take: TASTE_FAVORITE_LIMIT,
    });
    const excludeKeys = new Set(
      favorites.map((f) => `${f.media.sourceApi}:${f.media.externalId}`)
    );

    const matches = await recallItemsByVector(toVectorLiteral(profile.tasteVector), {
      excludeKeys,
      limit,
    });

    const basis =
      profile.favoriteTitles.length > 0
        ? profile.favoriteTitles.join(", ")
        : "your saved items";
    return matches.map((m) => ({
      result: m.result,
      reason: `Because you liked ${basis}`,
    }));
  } catch (error) {
    console.error("[itemVectors] recallForYou failed:", error);
    return [];
  }
}
