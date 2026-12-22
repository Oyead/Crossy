"use client";

import { useEffect, useRef, useState } from "react";
import ResultsGrid from "./ResultsGrid";
import ResultsSkeleton from "./ResultsSkeleton";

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

const TYPE_ORDER = ["movie", "tv", "music", "book", "game"];

function groupByType(items: ResultItem[]): Record<string, ResultItem[]> {
  const grouped: Record<string, ResultItem[]> = {};
  for (const item of items) {
    if (!grouped[item.type]) grouped[item.type] = [];
    grouped[item.type].push(item);
  }
  return grouped;
}

export default function LiveSearchResults({
  query,
  initialResults,
  partial,
}: LiveSearchResultsProps) {
  const [sections, setSections] = useState<Record<string, ResultItem[]>>(() =>
    groupByType(initialResults)
  );
  const [loading, setLoading] = useState<boolean>(partial);
  const cancelledRef = useRef(false);
  const initialResultsRef = useRef(initialResults);
  initialResultsRef.current = initialResults;

  useEffect(() => {
    cancelledRef.current = false;
    setSections(groupByType(initialResultsRef.current));
    setLoading(true);

    const controller = new AbortController();
    const run = async () => {
      try {
        const res = await fetch(
          `/api/search?q=${encodeURIComponent(query)}&format=stream`,
          { cache: "no-store", signal: controller.signal }
        );
        if (!res.ok || !res.body) throw new Error(`Stream failed: ${res.status}`);

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          let boundary = buffer.indexOf("\n\n");
          while (boundary !== -1) {
            const frame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            let event = "message";
            let data = "";
            for (const line of frame.split("\n")) {
              if (line.startsWith("event: ")) event = line.slice(7).trim();
              else if (line.startsWith("data: ")) data += line.slice(6);
            }
            if (data && !cancelledRef.current) {
              try {
                const payload = JSON.parse(data);
                if (event === "section" && typeof payload.type === "string") {
                  const items: ResultItem[] = Array.isArray(payload.items) ? payload.items : [];
                  setSections((prev) => ({ ...prev, [payload.type]: items }));
                } else if (event === "done" || event === "error") {
                  setLoading(false);
                }
              } catch {}
            }
            boundary = buffer.indexOf("\n\n");
          }
        }
      } catch {
        // Keep whatever sections already arrived on transient errors.
      } finally {
        if (!cancelledRef.current) setLoading(false);
      }
    };

    void run();
    return () => {
      cancelledRef.current = true;
      controller.abort();
    };
  }, [query]);

  const results = TYPE_ORDER.flatMap((type) => sections[type] ?? []).concat(
    Object.keys(sections)
      .filter((type) => !TYPE_ORDER.includes(type))
      .flatMap((type) => sections[type] ?? [])
  );

  if (results.length === 0) {
    return loading ? <ResultsSkeleton /> : null;
  }
  return <ResultsGrid results={results} query={query} />;
}
