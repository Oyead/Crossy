#!/usr/bin/env node
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: process.env.BENCH_URL ?? 'http://localhost:3100' },
    engine: { type: 'string', default: 'new' },
  },
});

const baseUrl = values.url.replace(/\/$/, '');

const QUERIES = [
  ['title', 'inception'],
  ['title', 'the matrix'],
  ['title', 'interstellar'],
  ['title', 'breaking bad'],
  ['title', 'dark'],
  ['title', 'blade runner'],
  ['title', 'stardew valley'],
  ['title', 'dune'],
  ['title', 'the last of us'],
  ['title', 'bohemian rhapsody'],
  ['vibe', 'cozy rainy day vibes'],
  ['vibe', 'cyberpunk neon dystopia'],
  ['vibe', 'mind bending dreams and reality'],
  ['vibe', 'epic space opera adventure'],
  ['vibe', 'melancholic introspective indie'],
  ['vibe', 'cozy small town mystery'],
  ['vibe', 'dark gothic atmospheric horror'],
  ['vibe', 'uplifting found family'],
  ['vibe', 'slow burn slow living'],
  ['vibe', 'retro synthwave nostalgia'],
];

async function streamSearch(query) {
  const start = performance.now();
  const res = await fetch(
    `${baseUrl}/api/search?q=${encodeURIComponent(query)}&format=stream&engine=${values.engine}`
  );
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let firstSectionMs = null;
  let plan = null;
  const categories = {};
  let doneMs = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let boundary = buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      let event = 'message';
      let data = '';
      for (const line of frame.split('\n')) {
        if (line.startsWith('event: ')) event = line.slice(7).trim();
        else if (line.startsWith('data: ')) data += line.slice(6);
      }
      if (data) {
        const payload = JSON.parse(data);
        if (event === 'plan') plan = payload;
        else if (event === 'section') {
          if (firstSectionMs === null) firstSectionMs = performance.now() - start;
          categories[payload.type] = payload.items;
        } else if (event === 'done') doneMs = performance.now() - start;
      }
      boundary = buffer.indexOf('\n\n');
    }
  }
  return { plan, categories, firstSectionMs, doneMs: doneMs ?? performance.now() - start };
}

const rows = [];
for (const [expectedIntent, query] of QUERIES) {
  try {
    const r = await streamSearch(query);
    const counts = Object.fromEntries(
      Object.entries(r.categories).map(([type, items]) => [type, items.length])
    );
    const top10 = Object.entries(r.categories)
      .flatMap(([type, items]) => items.map((item) => ({ ...item, type })))
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
      .slice(0, 10);
    rows.push({
      expectedIntent,
      query,
      intent: r.plan?.intent,
      counts,
      nonEmpty: Object.values(counts).filter((n) => n > 0).length,
      suggestedInTop10: top10.filter((i) => i.signals?.suggested > 0).length,
      meanSemanticTop10:
        top10.reduce((acc, i) => acc + (i.signals?.semantic ?? 0), 0) / (top10.length || 1),
      firstSectionMs: r.firstSectionMs,
      doneMs: r.doneMs,
      top10: top10.map((i) => `${i.type}:${i.title}`),
    });
  } catch (error) {
    rows.push({ expectedIntent, query, error: error.message });
  }
}

console.log(
  ['intent', 'query', 'plan', 'cats', 'sug10', 'sem10', 'firstMs', 'doneMs'].join('\t')
);
for (const r of rows) {
  if (r.error) {
    console.log(`${r.expectedIntent}\t${r.query}\tERROR: ${r.error}`);
    continue;
  }
  console.log(
    [
      r.expectedIntent,
      r.query,
      r.intent,
      r.nonEmpty + '/5',
      r.suggestedInTop10,
      r.meanSemanticTop10.toFixed(2),
      Math.round(r.firstSectionMs),
      Math.round(r.doneMs),
    ].join('\t')
  );
}

const ok = rows.filter((r) => !r.error);
const first = ok.map((r) => r.firstSectionMs).sort((a, b) => a - b);
const done = ok.map((r) => r.doneMs).sort((a, b) => a - b);
const p50 = (arr) => arr[Math.floor(arr.length * 0.5)] ?? 0;
const p95 = (arr) => arr[Math.floor(arr.length * 0.95)] ?? 0;
console.log('\nSummary:');
console.log(`  queries: ${rows.length}, errors: ${rows.length - ok.length}`);
console.log(`  all 5 categories: ${ok.filter((r) => r.nonEmpty === 5).length}/${ok.length}`);
console.log(`  intent matches: ${ok.filter((r) => r.intent === r.expectedIntent).length}/${ok.length}`);
console.log(`  first section p50/p95: ${Math.round(p50(first))} / ${Math.round(p95(first))} ms`);
console.log(`  done p50/p95: ${Math.round(p50(done))} / ${Math.round(p95(done))} ms`);
console.log(`  mean suggested in top10: ${(ok.reduce((a, r) => a + r.suggestedInTop10, 0) / ok.length).toFixed(1)}`);
console.log(`  mean semantic top10: ${(ok.reduce((a, r) => a + r.meanSemanticTop10, 0) / ok.length).toFixed(2)}`);
