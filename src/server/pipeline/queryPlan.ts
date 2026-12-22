import { buildQueryPlanPrompt } from '../ai/prompts';
import { generateTextWithFallback } from '../ai/llmClient';
import { queryPlanSchema, type QueryPlan } from '../ai/schemas';
import { getCachedJson, setCachedJson, normalizeQuery, CACHE_VERSION } from '../../lib/cache';
import { timed, type Timings } from '../../lib/trace';

const PLAN_CACHE_TTL = 6 * 60 * 60;
const PLAN_TIMEOUT_MS = 2500;
const PLAN_WAIT_MS = 4000;

export const MEDIA_TYPES = ['movie', 'tv', 'music', 'book', 'game'] as const;
export type MediaType = (typeof MEDIA_TYPES)[number];

function emptySuggestions(): QueryPlan['suggestions'] {
  return { movie: [], tv: [], music: [], book: [], game: [] };
}

const VIBE_HINTS =
  /\b(vibe|vibes|mood|cozy|dark|epic|melancholic|uplifting|nostalgic|relaxing|feeling|like|something|stories?|about|sad|happy|scary|funny|mind.?bending|atmospheric|slow|retro|gothic|synthwave|found family|space opera|rainy|horror|mystery|indie)\b/i;

export function fallbackPlan(query: string): QueryPlan {
  const words = query.trim().split(/\s+/).length;
  const intent: QueryPlan['intent'] =
    words <= 4 && !VIBE_HINTS.test(query) ? 'title' : 'vibe';
  return {
    intent,
    description: query,
    suggestions: emptySuggestions(),
  };
}

function planCacheKey(query: string): string {
  return `${CACHE_VERSION}:plan:${normalizeQuery(query)}`;
}

export async function planQuery(
  query: string,
  timings?: Timings
): Promise<{ plan: QueryPlan; cached: boolean }> {
  const key = planCacheKey(query);
  const cached = await timed(timings, 'plan:cache', () =>
    getCachedJson<QueryPlan>(key)
  );
  if (cached?.description) {
    return { plan: cached, cached: true };
  }

  const repairJson = (raw: string): string =>
    raw
      .replace(/"([^"]+)"\s+(by\s+[^,"\]]+)/gi, '"$1 $2"')
      .replace(/"([^"]+)"\s+(\([^)"\]]+\))/g, '"$1 $2"');

  const parsePlan = (text: string): QueryPlan | null => {
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      let parsed: unknown;
      try {
        parsed = JSON.parse(match[0]);
      } catch {
        parsed = JSON.parse(repairJson(match[0]));
      }
      const validated = queryPlanSchema.safeParse(parsed);
      if (!validated.success) {
        console.warn('[plan] invalid plan response:', validated.error.message);
        return null;
      }
      return {
        intent: validated.data.intent,
        description: validated.data.description.trim(),
        suggestions: {
          movie: validated.data.suggestions.movie.slice(0, 8),
          tv: validated.data.suggestions.tv.slice(0, 8),
          music: validated.data.suggestions.music.slice(0, 8),
          book: validated.data.suggestions.book.slice(0, 8),
          game: validated.data.suggestions.game.slice(0, 8),
        },
      };
    } catch {
      return null;
    }
  };

  const llmPromise = timed(timings, 'plan:llm', () =>
    generateTextWithFallback({
      prompt: buildQueryPlanPrompt(query),
      taskLabel: 'query-plan',
      task: 'general',
      timeoutMs: PLAN_TIMEOUT_MS,
      maxAttempts: 1,
      groqModel: 'openai/gpt-oss-20b',
    })
  );

  void llmPromise.then(
    ({ text, provider }) => {
      const plan = parsePlan(text);
      if (plan) {
        console.log(`[plan] via ${provider} for "${query}"`);
        void setCachedJson(key, plan, PLAN_CACHE_TTL);
      }
    },
    () => {}
  );

  const deadline = new Promise<null>((resolve) => setTimeout(() => resolve(null), PLAN_WAIT_MS));
  try {
    const result = await Promise.race([llmPromise.then((r) => r.text), deadline]);
    if (result === null) {
      console.warn(`[plan] timed out after ${PLAN_WAIT_MS}ms for "${query}"`);
      return { plan: fallbackPlan(query), cached: false };
    }
    const plan = parsePlan(result);
    if (!plan) return { plan: fallbackPlan(query), cached: false };
    await setCachedJson(key, plan, PLAN_CACHE_TTL);
    return { plan, cached: false };
  } catch (error) {
    console.error('[plan] failed:', error instanceof Error ? error.message : error);
    return { plan: fallbackPlan(query), cached: false };
  }
}
