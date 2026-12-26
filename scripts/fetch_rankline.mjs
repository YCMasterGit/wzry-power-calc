#!/usr/bin/env node
// 英雄上榜线 · 定时抓取脚本（零依赖，Node 18+ 内置 fetch）
// 作用：抓取「全部英雄 × 四区（安卓QQ/安卓微信/苹果QQ/苹果微信）」的最低上榜线，
//       压缩写入同目录的 rankline.json（GitHub Pages 直接对外提供静态 JSON，CORS 允许跨域）。
// 用法：在仓库根目录执行 `node scripts/fetch_rankline.mjs`，可选 `--html <文件>` 指定英雄名单来源。
// 容错：主源失败自动重试并切备用域；若成功条数骤降（< 上次 60%）则放弃覆盖，保留上一份好数据。

import fs from 'node:fs';
import path from 'node:path';

const PRIMARY = 'https://www.sapi.run/hero/select.php';
const FALLBACK = 'https://api.xxoo.team/hero/getHeroInfo.php';
const ZONES = ['aqq', 'awx', 'iqq', 'iwx'];
const CONCURRENCY = 6;
const TIMEOUT_MS = 9000;
const OUT_FILE = 'rankline.json';

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : '';
}

// 从页面源码的 HERO_DATA 中解析英雄名单（去重）
function loadHeroes(htmlPath) {
  const html = fs.readFileSync(htmlPath, 'utf8');
  const start = html.indexOf('const HERO_DATA = {');
  if (start < 0) throw new Error('页面源码里找不到 HERO_DATA');
  const end = html.indexOf('\n        };', start);
  const block = html.slice(start, end > 0 ? end : start + 60000);
  const names = [];
  const seen = new Set();
  const re = /\{\s*id:\s*\d+\s*,\s*name:\s*'([^']+)'/g;
  let m;
  while ((m = re.exec(block))) {
    const name = m[1].trim();
    if (name && !seen.has(name)) { seen.add(name); names.push(name); }
  }
  if (!names.length) throw new Error('HERO_DATA 解析到 0 个英雄');
  return names;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; wzry-rankline-bot/1.0)',
        'Accept': 'application/json,text/plain,*/*',
        'Referer': 'https://www.sapi.run/'
      }
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const text = await res.text();
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

function buildUrl(base, hero, zone) {
  return base + '?hero=' + encodeURIComponent(hero) + '&type=' + zone;
}

// 单条抓取：主源重试 2 次 → 备用域 1 次；返回 { kind:'ok'|'notfound'|'fail', rec, src }
async function fetchOne(hero, zone) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const json = await fetchJson(buildUrl(PRIMARY, hero, zone));
      if (json && json.code === 200 && json.data) return { kind: 'ok', src: 'primary', raw: json.data };
      if (json && json.code === 400) return { kind: 'notfound' };
      throw new Error('unexpected code ' + (json && json.code));
    } catch (e) {
      if (attempt < 2) await sleep(350 + Math.floor(Math.random() * 250));
    }
  }
  try {
    const json = await fetchJson(buildUrl(FALLBACK, hero, zone));
    if (json && json.code === 200 && json.data) return { kind: 'ok', src: 'fallback', raw: json.data };
    if (json && json.code === 400) return { kind: 'notfound' };
  } catch (e) { /* fallthrough */ }
  return { kind: 'fail' };
}

function toInt(v) { const n = parseInt(String(v == null ? '' : v).replace(/[^\d-]/g, ''), 10); return isNaN(n) ? 0 : n; }
function str(v) { return String(v == null ? '' : v).trim(); }

// 压缩记录：[国标, 省名, 省线, 市名, 市线, 区名, 区线, 采集时间]
function pack(raw) {
  const gb = toInt(raw.guobiao);
  const prov = toInt(raw.provincePower);
  const city = toInt(raw.cityPower);
  const area = toInt(raw.areaPower);
  if (!(gb > 0 && prov > 0 && city > 0 && area > 0)) return null;
  return [gb, str(raw.province), prov, str(raw.city), city, str(raw.area), area, str(raw.updatetime)];
}

async function main() {
  const cwd = process.cwd();
  let htmlPath = argValue('--html');
  if (!htmlPath) {
    for (const cand of ['index.html', 'calculator.html']) {
      if (fs.existsSync(path.join(cwd, cand))) { htmlPath = path.join(cwd, cand); break; }
    }
  }
  if (!htmlPath || !fs.existsSync(htmlPath)) throw new Error('找不到页面源码（index.html / calculator.html），可用 --html 指定');

  const heroes = loadHeroes(htmlPath);
  const tasks = [];
  for (const hero of heroes) for (const zone of ZONES) tasks.push({ hero, zone });

  console.log(`[rankline] 英雄 ${heroes.length} 个 × 区服 ${ZONES.length} 个 = ${tasks.length} 个请求，并发 ${CONCURRENCY}，超时 ${TIMEOUT_MS}ms`);
  const started = Date.now();

  const out = { heroes: {}, ok: 0, notFound: 0, failed: 0, fromPrimary: 0, fromFallback: 0, invalid: 0 };
  let cursor = 0;
  let done = 0;
  async function worker() {
    while (cursor < tasks.length) {
      const t = tasks[cursor++];
      const r = await fetchOne(t.hero, t.zone);
      done++;
      if (r.kind === 'ok') {
        const rec = pack(r.raw);
        if (rec) {
          out.ok++;
          if (r.src === 'fallback') out.fromFallback++; else out.fromPrimary++;
          if (!out.heroes[t.hero]) out.heroes[t.hero] = {};
          out.heroes[t.hero][t.zone] = rec;
        } else out.invalid++;
      } else if (r.kind === 'notfound') out.notFound++;
      else out.failed++;
      if (done % 100 === 0) console.log(`[rankline] 进度 ${done}/${tasks.length} · ok=${out.ok} notFound=${out.notFound} failed=${out.failed} fallback=${out.fromFallback} (${Math.round((Date.now() - started) / 1000)}s)`);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const durationMs = Date.now() - started;
  console.log(`[rankline] 抓取完成：ok=${out.ok} notFound=${out.notFound} failed=${out.failed} invalid=${out.invalid} primary=${out.fromPrimary} fallback=${out.fromFallback} 用时 ${Math.round(durationMs / 1000)}s`);

  const prevPath = path.join(cwd, OUT_FILE);
  let prev = null;
  try { if (fs.existsSync(prevPath)) prev = JSON.parse(fs.readFileSync(prevPath, 'utf8')); } catch (e) { prev = null; }
  const prevOk = prev && prev.stats && typeof prev.stats.ok === 'number' ? prev.stats.ok : 0;

  if (out.ok === 0) {
    console.error('[rankline] 本轮一条都没抓到（上游/网络异常），保留原有 rankline.json 不覆盖');
    process.exit(0);
  }
  if (prevOk > 0 && out.ok < prevOk * 0.6) {
    console.error(`[rankline] 本轮仅成功 ${out.ok} 条，远低于上一份 ${prevOk} 条（疑似上游异常），保留原有 rankline.json 不覆盖`);
    process.exit(0);
  }

  const now = new Date();
  const payload = {
    schema: 1,
    generatedAt: now.toISOString(),
    generatedAtMs: now.getTime(),
    source: 'sapi.run（主）+ api.xxoo.team（备用）',
    zones: ZONES,
    stats: {
      heroes: heroes.length, ok: out.ok, notFound: out.notFound, failed: out.failed, invalid: out.invalid,
      fromPrimary: out.fromPrimary, fromFallback: out.fromFallback, durationMs
    },
    // 每个英雄：{ aqq: [国标, 省名, 省线, 市名, 市线, 区名, 区线, 采集时间], ... }
    heroes: out.heroes
  };

  // 上一份数据比本轮更"新鲜"时不回退（比如上游偶发返回旧缓存）
  if (prev && prev.generatedAtMs) {
    const prevHas = prev.stats && prev.stats.heroes;
    if (prevHas === heroes.length && prevOk > out.ok) {
      console.error(`[rankline] 上一份成功 ${prevOk} 条 > 本轮 ${out.ok} 条，保留上一份更完整的快照`);
      process.exit(0);
    }
  }

  fs.writeFileSync(prevPath, JSON.stringify(payload) + '\n', 'utf8');
  const kb = Math.round(fs.statSync(prevPath).size / 1024 * 10) / 10;
  console.log(`[rankline] 已写入 ${OUT_FILE}（${kb} KB，${Object.keys(out.heroes).length} 个英雄有数据）`);
}

main().catch((e) => { console.error('[rankline] 运行失败：', e && e.stack || e); process.exit(1); });