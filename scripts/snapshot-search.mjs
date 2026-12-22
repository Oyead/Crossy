#!/usr/bin/env node
import { writeFileSync, readFileSync } from 'node:fs';
import { Redis } from '@upstash/redis';

const baseUrl = (process.env.BENCH_URL ?? 'http://localhost:3100').replace(/\/$/, '');
const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

const QUERIES = [
  'inception', 'the matrix', 'interstellar', 'breaking bad', 'dark',
  'blade runner', 'stardew valley', 'dune', 'the last of us', 'bohemian rhapsody',
  'cozy rainy day vibes', 'cyberpunk neon dystopia', 'mind bending dreams and reality',
  'epic space opera adventure', 'melancholic introspective indie', 'cozy small town mystery',
  'dark gothic atmospheric horror', 'uplifting found family', 'slow burn slow living',
  'retro synthwave nostalgia',
];

const SNAPSHOT_PREFIXES = ['v7:plan:', 'v7:provider:', 'v7:lookup:', 'embed:'];

function parseTiming(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(',')) {
    const m = part.trim().match(/^([^;=]+);dur=([\d.]+)/);
    if (m) out[m[1]] = Number(m[2]);
  }
  return out;
}

async function clearResultCache() {
  const keys = await redis.keys('v7:v2:search:*');
  if (keys.length) await redis.del(...keys);
}

async function dumpSnapshots() {
  const data = {};
  for (const prefix of SNAPSHOT_PREFIXES) {
    const keys = await redis.keys(`${prefix}*`);
    for (let i = 0; i < keys.length; i += 50) {
      const batch = keys.slice(i, i + 50);
      const vals = await redis.mget(batch);
      batch.forEach((k, idx) => {
        if (vals[idx] !== null && vals[idx] !== undefined) data[k] = vals[idx];
      });
    }
  }
  return data;
}

async function restoreSnapshots(data) {
  for (const prefix of SNAPSHOT_PREFIXES) {
    const existing = await redis.keys(`${prefix}*`);
    if (existing.length) {
      for (let i = 0; i < existing.length; i += 100) {
        await redis.del(...existing.slice(i, i + 100));
      }
    }
  }
  const entries = Object.entries(data);
  for (let i = 0; i < entries.length; i += 40) {
    const batch = entries.slice(i, i + 40).filter(([k]) => k !== 'embed:cooldown:gemini');
    if (batch.length === 0) continue;
    const pipeline = redis.pipeline();
    for (const [k, v] of batch) {
      if (k === 'embed:cooldown:gemini') continue;
      pipeline.set(k, v, { ex: 30 * 24 * 60 * 60 });
    }
    await pipeline.exec();
  }
  const cooldown = data['embed:cooldown:gemini'];
  if (cooldown) {
    const ttl = Math.max(1, Math.ceil((Number(cooldown) - Date.now()) / 1000));
    await redis.set('embed:cooldown:gemini', cooldown, { ex: ttl });
  } else {
    await redis.del('embed:cooldown:gemini');
  }
}

async function runQueries() {
  const rows = [];
  for (const query of QUERIES) {
    const start = performance.now();
    const res = await fetch(`${baseUrl}/api/search?q=${encodeURIComponent(query)}&format=json`);
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${query}`);
    const body = await res.json();
    const totalMs = performance.now() - start;
    const timing = parseTiming(res.headers.get('server-timing'));
    const ordered = (body.results ?? []).map((item) => ({
      id: `${item.provider}:${item.title}`,
      type: item.type,
      score: Number((item.score ?? 0).toFixed(6)),
      signals: item.signals,
    }));
    rows.push({
      query,
      plan: body.plan,
      ordered,
      totalMs: Math.round(totalMs),
      timing,
    });
  }
  return rows;
}

function compare(before, after) {
  let exact = 0;
  let scoreDrift = 0;
  let orderChanged = 0;
  for (let i = 0; i < before.length; i++) {
    const b = before[i];
    const a = after[i];
    const bIds = b.ordered.map((x) => x.id);
    const aIds = a.ordered.map((x) => x.id);
    const sameOrder = bIds.length === aIds.length && bIds.every((id, idx) => id === aIds[idx]);
    const maxScoreDiff = Math.max(
      0,
      ...b.ordered.map((x, idx) => Math.abs(x.score - (a.ordered[idx]?.score ?? 0)))
    );
    if (sameOrder && maxScoreDiff < 1e-6) exact++;
    else {
      if (sameOrder) scoreDrift++;
      else orderChanged++;
      console.log(`  DIFF ${b.query}: orderSame=${sameOrder} maxScoreDiff=${maxScoreDiff.toFixed(4)}`);
      if (!sameOrder) {
        console.log(`    before: ${bIds.slice(0, 8).join(' | ')}`);
        console.log(`    after:  ${aIds.slice(0, 8).join(' | ')}`);
      }
    }
  }
  console.log(`  exact: ${exact}/${before.length}, scoreDrift: ${scoreDrift}, orderChanged: ${orderChanged}`);
}

const [cmd, label] = process.argv.slice(2);
if (cmd === 'save') {
  await clearResultCache();
  const snapshots = await dumpSnapshots();
  const rows = await runQueries();
  const postSnapshots = await dumpSnapshots();
  writeFileSync(`/tmp/opencode/${label}.json`, JSON.stringify({ snapshots, postSnapshots, rows }, null, 2));
  console.log(`Saved ${label}: ${Object.keys(snapshots).length} redis keys, ${rows.length} queries`);
} else if (cmd === 'replay') {
  const baseline = JSON.parse(readFileSync(`/tmp/opencode/${label}.json`, 'utf8'));
  await restoreSnapshots({ ...baseline.snapshots, ...(baseline.postSnapshots ?? {}) });
  await clearResultCache();
  const rows = await runQueries();
  writeFileSync(`/tmp/opencode/${label}-replay.json`, JSON.stringify({ rows }, null, 2));
  console.log(`Replayed ${label}:`);
  compare(baseline.rows, rows);
  const avg = (arr, key) => Math.round(arr.reduce((a, r) => a + (key ? r.timing[key] ?? 0 : r.totalMs), 0) / arr.length);
  console.log(`  baseline total avg: ${avg(baseline.rows)}ms, replay total avg: ${avg(rows)}ms`);
  console.log(`  baseline plan:llm avg: ${avg(baseline.rows, 'plan:llm')}ms, replay: ${avg(rows, 'plan:llm')}ms`);
} else {
  console.error('usage: snapshot-search.mjs save|replay <label>');
  process.exit(1);
}
