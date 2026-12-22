#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: process.env.BENCH_URL ?? 'http://localhost:3000' },
    query: { type: 'string', default: 'inception' },
    queries: { type: 'string' },
    'queries-file': { type: 'string' },
    path: { type: 'string', default: '/api/search?q={query}' },
    runs: { type: 'string', default: '20' },
    warmup: { type: 'string', default: '1' },
    cookie: { type: 'string' },
  },
});

const baseUrl = values.url.replace(/\/$/, '');
const runs = Number(values.runs);
const warmup = Number(values.warmup);
const headers = values.cookie ? { Cookie: values.cookie } : {};

if (!Number.isFinite(runs) || runs < 1) {
  console.error('--runs must be a positive integer');
  process.exit(1);
}

function loadQueries() {
  const list = [];
  if (values.queries) {
    list.push(...values.queries.split(',').map((q) => q.trim()).filter(Boolean));
  }
  if (values['queries-file']) {
    const text = readFileSync(values['queries-file'], 'utf8');
    list.push(...text.split(/\r?\n/).map((q) => q.trim()).filter(Boolean));
  }
  return Array.from(new Set(list));
}

const queryList = loadQueries();
const isColdSweep = queryList.length > 0;

async function request(query) {
  const endpoint = values.path.replace('{query}', encodeURIComponent(query));
  const start = performance.now();
  try {
    const res = await fetch(`${baseUrl}${endpoint}`, { headers });
    await res.arrayBuffer();
    return {
      query,
      ms: performance.now() - start,
      status: res.status,
      serverTiming: res.headers.get('server-timing'),
    };
  } catch (error) {
    console.error(`\nRequest to ${baseUrl}${endpoint} failed: ${error.message}`);
    process.exit(1);
  }
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[index];
}

function parseServerTiming(header) {
  const spans = new Map();
  if (!header) return spans;
  for (const part of header.split(',')) {
    const match = part.trim().match(/^([^;]+);dur=([\d.]+)/);
    if (!match) continue;
    const [, name, dur] = match;
    if (!spans.has(name)) spans.set(name, []);
    spans.get(name).push(Number(dur));
  }
  return spans;
}

const results = [];

if (isColdSweep) {
  for (const query of queryList) {
    results.push(await request(query));
  }
} else {
  for (let i = 0; i < warmup; i++) {
    await request(values.query);
  }
  for (let i = 0; i < runs; i++) {
    results.push(await request(values.query));
  }
}

const failed = results.filter((r) => r.status >= 400);
if (failed.length > 0) {
  console.error(`\n${failed.length}/${results.length} requests failed (status ${failed[0].status}).`);
}

const times = results.map((r) => r.ms).sort((a, b) => a - b);
const sum = times.reduce((acc, ms) => acc + ms, 0);

console.log(`\n${baseUrl}${values.path}`);
if (isColdSweep) {
  console.log(`cold sweep: ${queryList.length} unique queries, warmup=0\n`);
} else {
  console.log(`query="${values.query}" warmup=${warmup} runs=${runs}\n`);
}
console.log(`min    ${times[0].toFixed(1)} ms`);
console.log(`mean   ${(sum / times.length).toFixed(1)} ms`);
console.log(`p50    ${percentile(times, 50).toFixed(1)} ms`);
console.log(`p95    ${percentile(times, 95).toFixed(1)} ms`);
console.log(`max    ${times[times.length - 1].toFixed(1)} ms`);

if (isColdSweep) {
  console.log('\nPer-query:');
  for (const r of [...results].sort((a, b) => b.ms - a.ms)) {
    console.log(`  ${r.ms.toFixed(1).padStart(8)} ms  ${r.query}`);
  }
}

const aggregated = new Map();
for (const r of results) {
  for (const [name, durs] of parseServerTiming(r.serverTiming)) {
    if (!aggregated.has(name)) aggregated.set(name, []);
    aggregated.get(name).push(...durs);
  }
}
if (aggregated.size > 0) {
  console.log('\nServer-Timing (mean / p95 across requests):');
  for (const [name, durs] of [...aggregated].sort((a, b) => b[1].length - a[1].length)) {
    const sorted = durs.sort((a, b) => a - b);
    const mean = sorted.reduce((acc, ms) => acc + ms, 0) / sorted.length;
    console.log(`  ${name.padEnd(16)} ${mean.toFixed(1).padStart(7)} ms / ${percentile(sorted, 95).toFixed(1).padStart(7)} ms  (n=${sorted.length})`);
  }
}
