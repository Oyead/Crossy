"use client";

import { useEffect, useRef, useState } from "react";
import ResultsGrid from "./ResultsGrid";

interface ResultItem {
  id: string;
  title: string;
  description?: string;
  coverImage?: string;
  provider: string;
  type: string;
  reason?: string;
  genres?: string[];
  creators?: string[];
  rating?: number;
  releaseDate?: string;
  confidence?: number;
}

interface LiveSearchResultsProps {
  query: string;
  initialResults: ResultItem[];
  partial: boolean;
}

const POLL_DELAYS_MS = [2500, 3000, 4000, 5000];

function mergeWithoutJump(base: ResultItem[], incoming: ResultItem[]): ResultItem[] {
  const seen = new Set(base.map((r) => `${r.provider}:${r.type}:${r.id}`));
  const appended = incoming.filter((r) => {
    const key = `${r.provider}:${r.type}:${r.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return [...base, ...appended];
}

export default function LiveSearchResults({
  query,
  initialResults,
  partial,
}: LiveSearchResultsProps) {
  const [results, setResults] = useState<ResultItem[]>(initialResults);
  const [isPartial, setIsPartial] = useState<boolean>(partial);
  const cancelledRef = useRef(false);

  useEffect(() => {
    cancelledRef.current = false;
    return () => {
      cancelledRef.current = true;
    };
  }, [query]);

  useEffect(() => {
    if (!isPartial) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;

    const poll = async () => {
      if (cancelledRef.current) return;
      try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(query)}`, {
          cache: "no-store",
        });
        if (!res.ok) throw new Error(`Refetch failed: ${res.status}`);
        const data = await res.json();
        if (cancelledRef.current) return;
        const full: ResultItem[] = Array.isArray(data.results) ? data.results : [];
        setResults((prev) => mergeWithoutJump(prev, full));
        if (!data.partial) {
          setIsPartial(false);
          return;
        }
      } catch {
        // Keep the fast results on transient errors; retry on the next tick.
      }
      if (attempt < POLL_DELAYS_MS.length && !cancelledRef.current) {
        timer = setTimeout(poll, POLL_DELAYS_MS[attempt++]);
      }
    };

    timer = setTimeout(poll, POLL_DELAYS_MS[attempt++]);
    return () => {
      if (timer) clearTimeout(timer);
    };
  }, [query, isPartial]);

  if (results.length === 0) return null;
  return <ResultsGrid results={results} query={query} />;
}
