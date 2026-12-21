"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Sparkles } from "lucide-react";
import { useSession } from "next-auth/react";

interface ForYouPick {
  id: string;
  title: string;
  type: string;
  provider: string;
  coverImage?: string;
  description?: string;
  rating?: number;
  reason?: string;
}

const TYPE_BG: Record<string, string> = {
  movie: "bg-[#D2E9F9]",
  tv: "bg-[#D2E9F9]",
  music: "bg-[#FAD3A2]",
  book: "bg-[#E8C5C8]",
  game: "bg-[#FFEAA7]",
};

export default function ForYouSection() {
  const { status } = useSession();
  const [picks, setPicks] = useState<ForYouPick[]>([]);

  useEffect(() => {
    if (status !== "authenticated") return;
    let cancelled = false;
    fetch("/api/recommendations/for-you")
      .then((res) => (res.ok ? res.json() : []))
      .then((data) => {
        if (!cancelled && Array.isArray(data) && data.length > 0) setPicks(data);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [status]);

  if (status !== "authenticated" || picks.length === 0) return null;

  return (
    <div className="mx-auto w-full max-w-7xl px-4 pb-16 sm:px-6">
      <div className="relative rounded-2xl border-2 border-[#1a1a15] bg-white/60 p-4 shadow-[6px_6px_0px_#1a1a15] backdrop-blur-sm sm:p-8">
        <span className="absolute -top-1.5 -left-1.5 h-3 w-3 border border-white bg-[#1a1a15]" />
        <span className="absolute -top-1.5 -right-1.5 h-3 w-3 border border-white bg-[#1a1a15]" />
        <span className="absolute -bottom-1.5 -left-1.5 h-3 w-3 border border-white bg-[#1a1a15]" />
        <span className="absolute -bottom-1.5 -right-1.5 h-3 w-3 border border-white bg-[#1a1a15]" />

        <div className="mb-5 flex flex-col items-start gap-2 border-b-2 border-dashed border-[#1a1a15]/20 pb-4 sm:mb-6 sm:flex-row sm:items-center sm:gap-3">
          <h2 className="inline-flex items-center gap-2 border-2 border-[#1a1a15] bg-[#E8C5C8] px-3 py-1 text-lg font-black text-[#1a1a15] shadow-[3px_3px_0px_#1a1a15] sm:px-4 sm:text-2xl">
            <Sparkles className="h-4 w-4 sm:h-5 sm:w-5" />
            For You
          </h2>
          <span className="text-xs font-bold leading-snug text-[#1a1a15]/60">
            Based on your favorites, across every medium
          </span>
        </div>

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 lg:grid-cols-4 xl:grid-cols-5">
          {picks.map((pick) => (
            <Link
              key={`${pick.type}-${pick.id}`}
              href={`/media/${pick.type}/${encodeURIComponent(pick.id)}`}
              className={`group min-w-0 rounded-xl border-2 border-[#1a1a15] p-2.5 sm:p-3 ${TYPE_BG[pick.type] ?? "bg-white"} retro-shadow-sm transition-all duration-200 hover:translate-x-0.5 hover:translate-y-0.5`}
            >
              <div className="flex aspect-[4/5] items-center justify-center overflow-hidden rounded-lg border border-[#1a1a15]/30 bg-white">
                {pick.coverImage ? (
                  <img
                    src={pick.coverImage}
                    alt={`${pick.title} cover`}
                    className="h-full w-full object-cover"
                  />
                ) : (
                  <span className="text-xs font-black uppercase text-[#1a1a15]/40">
                    {pick.type}
                  </span>
                )}
              </div>
              <p className="mt-2 line-clamp-2 text-sm font-bold leading-snug text-[#1a1a15] transition-colors group-hover:text-[#4F46E5] sm:line-clamp-1">
                {pick.title}
              </p>
              <p className="mt-0.5 line-clamp-2 text-[11px] font-semibold uppercase leading-snug tracking-wide text-[#1a1a15]/50">
                {pick.type} · {pick.reason}
              </p>
            </Link>
          ))}
        </div>
      </div>
    </div>
  );
}
