import { NextResponse } from "next/server"
import { processMediaQueryFastPhase } from "@/server/pipeline/mediaPipeline"
import { createTimings } from "@/lib/trace"
import { logSearchQueryAsync } from "@/lib/analytics"
import { runAfter } from "@/lib/background"
import { getCurrentUserId } from "@/lib/auth"

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url)
  const query = searchParams.get('q')

  if (!query) {
    return NextResponse.json({ error: 'Query parameter is required' }, { status: 400 })
  }

  const timings = createTimings()

  return timings.time('total', async () => {
    const authPromise = timings.time('auth', () => getCurrentUserId()).catch((error) => {
      console.error("[search] Failed to resolve user:", error)
      return null
    })

    try {
      const phase = await processMediaQueryFastPhase(query, timings, authPromise)
      const response = NextResponse.json(phase)
      response.headers.set('Server-Timing', timings.toHeader())

      runAfter(() => logSearchQueryAsync(query, "text"))

      return response
    } catch (error) {
      return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
    }
  })
}