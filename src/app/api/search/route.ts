import { NextResponse } from "next/server";
import { runSearch } from "@/server/pipeline/searchEngine";
import { processMediaQuery } from "@/server/pipeline/mediaPipeline";
import { createTimings } from "@/lib/trace";
import { logSearchQueryAsync } from "@/lib/analytics";
import { runAfter } from "@/lib/background";

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const query = searchParams.get("q");

  if (!query) {
    return NextResponse.json({ error: "Query parameter is required" }, { status: 400 });
  }

  const timings = createTimings();
  const format = searchParams.get("format") ?? "json";
  const engine = searchParams.get("engine") ?? "new";

  runAfter(() => logSearchQueryAsync(query, "text"));

  if (engine === "old") {
    return timings.time("total", async () => {
      try {
        const results = await processMediaQuery(query, timings);
        const response = NextResponse.json({ results, partial: false, engine: "old" });
        response.headers.set("Server-Timing", timings.toHeader());
        return response;
      } catch (error) {
        return NextResponse.json({ error: "Internal server error" }, { status: 500 });
      }
    });
  }

  if (format === "stream") {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        const send = (event: string, data: unknown) => {
          controller.enqueue(
            encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
          );
        };
        try {
          await timings.time("total", () =>
            runSearch(
              query,
              {
                onPlan: (plan, cached) =>
                  send("plan", {
                    intent: plan.intent,
                    description: plan.description,
                    cached,
                  }),
                onCategory: (category) =>
                  send("section", { type: category.type, items: category.items }),
              },
              timings
            )
          );
          send("done", { serverTiming: timings.toHeader() });
        } catch (error) {
          console.error("[search] stream failed:", error);
          send("error", { message: "Search failed" });
        } finally {
          controller.close();
        }
      },
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
  }

  return timings.time("total", async () => {
    try {
      const outcome = await runSearch(query, {}, timings);
      const response = NextResponse.json({
        plan: outcome.plan,
        results: outcome.results,
        categories: outcome.categories,
        partial: false,
        engine: "new",
      });
      response.headers.set("Server-Timing", timings.toHeader());
      return response;
    } catch (error) {
      console.error("[search] request failed:", error);
      return NextResponse.json({ error: "Internal server error" }, { status: 500 });
    }
  });
}
