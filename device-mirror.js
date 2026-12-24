// Reads the daily device mirror published as GitHub Release assets.
// scripts/build-mirror.js writes the files; the format is described there.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { promisify } = require('util');

const gunzip = promisify(zlib.gunzip);

const REPO = process.env.MIRROR_REPO || 'MauroCle/Buscador-SRN';
const LOCAL_DIR = process.env.MIRROR_DIR || ''; // local testing: folder written by build-mirror.js
const RELEASES = 'https://github.com/' + REPO + '/releases';

// Optional: a fine-grained GitHub token limited to this repo with "Actions:
// read and write". With it, an outdated copy triggers its own update.
const TOKEN = process.env.MIRROR_TOKEN || '';
const WORKFLOW_REF = process.env.MIRROR_REF || 'main';
const SOURCE_URL = 'https://api.datalake.sante.service.ec.europa.eu/eudamed-udi-full/?format=json&api-version=v1.0';

const FORMAT = 1;
const BLOCK_ROWS = 250;
const BUCKETS = 4096;
const INDEX_FIELDS = ['REFERENCE', 'PRIMARY_DI', 'BASIC_UDI', 'DEVICE_MODEL'];

const MANIFEST_TTL_MS = 60 * 60 * 1000;
const OUTDATED_TTL_MS = 2 * 60 * 1000; // look for the new copy often while it is being built
const SOURCE_TTL_MS = 15 * 60 * 1000;
const SOURCE_RETRY_MS = 2 * 60 * 1000;  // after a failed check
const SOURCE_WAIT_MS = 2500;           // longest a search waits for the check
const TRIGGER_EVERY_MS = 45 * 60 * 1000;
const TOKEN_TTL_MS = 6 * 60 * 60 * 1000;
const TOKEN_WARN_MS = 21 * 24 * 60 * 60 * 1000; // announce the expiry three weeks ahead
const FAIL_TTL_MS = 30 * 1000;
const SIGNED_URL_TTL_MS = 10 * 60 * 1000;
const TIMEOUT_MS = 20000;
const CACHE_BYTES = 48 * 1024 * 1024;
const PAGE_ROWS = 2000;       // contiguous rows of one SRN: a single range request
const FIELD_PAGE_ROWS = 500;  // index hits are scattered, so also cap the blocks
const FIELD_PAGE_BLOCKS = 40;
const PARALLEL = 8;

/* ---------- Shared with the builder ---------- */

// Exact match ignoring case and repeated/outer spaces.
function normKey(value) {
  return String(value == null ? '' : value).trim().replace(/\s+/g, ' ').toUpperCase().normalize('NFC').slice(0, 200);
}

function bucketOf(key) {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 0x01000193);
  h ^= h >>> 15;
  return (h >>> 0) % BUCKETS;
}

/* ---------- Remote files ---------- */

class MirrorError extends Error {
  constructor(message, status) { super(message); this.mirror = true; this.status = status || 0; }
}

const signedUrls = new Map(); // asset -> { url, until }
const cache = new Map();      // asset:offset -> Buffer (LRU)
let cacheSize = 0;

async function request(url, opts) {
  try {
    return await fetch(url, Object.assign({ signal: AbortSignal.timeout(TIMEOUT_MS) }, opts));
  } catch (e) {
    throw new MirrorError('GitHub unreachable: ' + e.message);
  }
}

// GitHub answers each asset with a redirect to a short-lived signed URL.
async function signedUrl(asset) {
  const hit = signedUrls.get(asset);
  if (hit && hit.until > Date.now()) return hit.url;
  const res = await request(RELEASES + '/download/' + asset, { redirect: 'manual' });
  const url = res.headers.get('location');
  if (res.status !== 302 || !url) throw new MirrorError('GitHub HTTP ' + res.status, res.status);
  signedUrls.set(asset, { url, until: Date.now() + SIGNED_URL_TTL_MS });
  return url;
}

async function fetchRange(tag, file, start, length) {
  if (LOCAL_DIR) {
    const fh = await fs.promises.open(path.join(LOCAL_DIR, file));
    try {
      const buf = Buffer.alloc(length);
      await fh.read(buf, 0, length, start);
      return buf;
    } finally { await fh.close(); }
  }
  const asset = tag + '/' + file;
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise(r => setTimeout(r, 400 * attempt));
    try {
      const res = await request(await signedUrl(asset), {
        headers: { Range: 'bytes=' + start + '-' + (start + length - 1) }
      });
      if (res.status !== 206) throw new MirrorError('GitHub HTTP ' + res.status, res.status);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length !== length) throw new MirrorError('Truncated answer from GitHub');
      return buf;
    } catch (e) {
      last = e.mirror ? e : new MirrorError(e.message);
      signedUrls.delete(asset);
      if (last.status === 404) break;
    }
  }
  throw last;
}

function cached(key) {
  const buf = cache.get(key);
  if (buf) { cache.delete(key); cache.set(key, buf); }
  return buf;
}

function remember(key, buf) {
  if (cache.has(key) || buf.length > CACHE_BYTES / 4) return;
  cache.set(key, buf);
  cacheSize += buf.length;
  for (const [k, b] of cache) {
    if (cacheSize <= CACHE_BYTES) break;
    cache.delete(k);
    cacheSize -= b.length;
  }
}

/* ---------- Manifest ---------- */

let current = null;   // newest manifest, prepared by prepare()
let previous = null;  // kept so searches already paging can finish
let checkedAt = 0;
let failedAt = 0;
let loading = null;

function offsets(lengths) {
  const out = new Float64Array(lengths.length + 1);
  for (let i = 0; i < lengths.length; i++) out[i + 1] = out[i] + lengths[i];
  return out;
}

function prepare(m) {
  if (m.format !== FORMAT || m.blockRows !== BLOCK_ROWS || m.buckets !== BUCKETS) {
    throw new MirrorError('Unsupported mirror format');
  }
  const srns = new Map();
  const blockStart = []; // first row id of each block
  let row = 0;
  for (let i = 0; i < m.srns.length; i++) {
    const count = m.srnRows[i];
    srns.set(m.srns[i], { start: row, end: row + count });
    for (let r = 0; r < count; r += BLOCK_ROWS) blockStart.push(row + r);
    row += count;
  }
  if (row !== m.rows || blockStart.length !== m.blockBytes.length) throw new MirrorError('Inconsistent mirror manifest');
  blockStart.push(row);
  const indexes = {};
  for (const f of INDEX_FIELDS) indexes[f] = offsets(m.indexBytes[f]);
  return {
    tag: m.tag, rows: m.rows, sourceDate: m.sourceDate, keys: m.keys,
    srns, blockStart: Float64Array.from(blockStart), blockOffset: offsets(m.blockBytes), indexes
  };
}

async function loadManifest() {
  let raw;
  if (LOCAL_DIR) {
    raw = await fs.promises.readFile(path.join(LOCAL_DIR, 'manifest.json.gz'));
  } else {
    // "latest" moves in one step when the daily release is published, so the
    // manifest and the files it describes always belong together.
    const res = await request(RELEASES + '/latest/download/manifest.json.gz');
    if (!res.ok) throw new MirrorError('GitHub HTTP ' + res.status, res.status);
    try { raw = Buffer.from(await res.arrayBuffer()); } catch (e) { throw new MirrorError(e.message); }
  }
  const m = JSON.parse((await gunzip(raw)).toString('utf8'));
  if (current && current.tag === m.tag) return;
  const next = prepare(m);
  previous = current;
  current = next;
}

async function getManifest() {
  const now = Date.now();
  if (current && now - checkedAt < (isOutdated(current) ? OUTDATED_TTL_MS : MANIFEST_TTL_MS)) return current;
  if (!current && now - failedAt < FAIL_TTL_MS) throw new MirrorError('GitHub unavailable (recent failure)');
  if (!loading) {
    loading = loadManifest()
      .then(() => { checkedAt = Date.now(); })
      .catch(e => {
        failedAt = Date.now();
        // Keep serving the copy we know; look again in five minutes.
        if (current) checkedAt = Date.now() - (isOutdated(current) ? 0 : MANIFEST_TTL_MS - 5 * 60 * 1000);
        throw e.mirror ? e : new MirrorError(e.message);
      })
      .finally(() => { loading = null; });
  }
  if (current) { loading.catch(() => {}); return current; }
  await loading;
  return current;
}

/* ---------- Is our copy the newest one? ---------- */

let sourceDate = 0;       // Last-Modified of EUDAMED's file (ms), 0 = unknown
let sourceCheckedAt = 0;
let sourceFailed = false; // EUDAMED did not answer the last check
let sourceLoading = null;
let triggeredAt = 0;      // last update request GitHub accepted
let triggerTriedAt = 0;

function isOutdated(m) {
  // Last-Modified has whole seconds, hence the margin.
  return sourceDate > Date.parse(m.sourceDate) + 1000;
}

// Asks EUDAMED for one byte only to read the date of its current file. That
// makes weekends and holidays irrelevant: without a newer file we are up to date.
function checkSource() {
  if (Date.now() - sourceCheckedAt < (sourceFailed ? SOURCE_RETRY_MS : SOURCE_TTL_MS)) return Promise.resolve();
  if (!sourceLoading) {
    sourceLoading = (async () => {
      const res = await fetch(SOURCE_URL, { headers: { Range: 'bytes=0-0' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      const date = Date.parse(res.headers.get('last-modified') || '');
      // A server ignoring Range would start sending 1.9 GB: never read the body.
      if (res.body) await res.body.cancel();
      if (res.status !== 206 || !date) throw new Error('HTTP ' + res.status);
      sourceDate = date;
      sourceFailed = false;
    })()
      .catch(e => { sourceFailed = true; console.error('  No se pudo consultar la fecha de EUDAMED:', e.message); })
      .finally(() => { sourceCheckedAt = Date.now(); sourceLoading = null; });
  }
  return sourceLoading;
}

let tokenProblem = null;  // { state: 'expired' | 'expiring' | 'denied', date? }
let tokenCheckedAt = 0;
let tokenLoading = null;

function githubHeaders() {
  return { Authorization: 'Bearer ' + TOKEN, Accept: 'application/vnd.github+json', 'User-Agent': 'buscador-srn' };
}

// GitHub answers 401 to an expired or deleted token and otherwise reports the
// expiry date in a header. Network problems say nothing about the token.
function readTokenState(res) {
  if (res.status === 401) { tokenProblem = { state: 'expired' }; return; }
  const until = Date.parse(res.headers.get('github-authentication-token-expiration') || '');
  if (until && until - Date.now() < TOKEN_WARN_MS) {
    tokenProblem = { state: 'expiring', date: new Date(until).toISOString() };
  } else if (res.ok && !(tokenProblem && tokenProblem.state === 'denied')) {
    tokenProblem = null;
  }
}

function checkToken() {
  if (!TOKEN || Date.now() - tokenCheckedAt < TOKEN_TTL_MS) return Promise.resolve();
  if (!tokenLoading) {
    tokenLoading = fetch('https://api.github.com/repos/' + REPO, {
      headers: githubHeaders(), signal: AbortSignal.timeout(TIMEOUT_MS)
    })
      .then(res => { readTokenState(res); tokenCheckedAt = Date.now(); if (res.body) return res.body.cancel(); })
      .catch(e => {
        tokenCheckedAt = Date.now() - TOKEN_TTL_MS + 5 * 60 * 1000; // try again in 5 minutes
        console.error('  No se pudo comprobar el token de GitHub:', e.message);
      })
      .finally(() => { tokenLoading = null; });
  }
  return tokenLoading;
}

async function requestUpdate() {
  if (!TOKEN || Date.now() - triggerTriedAt < TRIGGER_EVERY_MS) return;
  triggerTriedAt = Date.now();
  try {
    const res = await fetch('https://api.github.com/repos/' + REPO + '/actions/workflows/mirror.yml/dispatches', {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, githubHeaders()),
      body: JSON.stringify({ ref: WORKFLOW_REF }),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (res.ok && tokenProblem && tokenProblem.state === 'denied') tokenProblem = null;
    readTokenState(res);
    if (res.status === 403) tokenProblem = { state: 'denied' };
    if (!res.ok) throw new Error('HTTP ' + res.status);
    triggeredAt = Date.now();
    console.log('  Copia desactualizada: se pidió la actualización a GitHub Actions');
  } catch (e) {
    console.error('  No se pudo pedir la actualización:', e.message);
    triggerTriedAt = Date.now() - TRIGGER_EVERY_MS + 5 * 60 * 1000; // try again in 5 minutes
  }
}

// 'latest' | 'updating' | 'outdated' | 'unverified' (EUDAMED does not answer)
// | 'checking' (no answer yet). Never fails nor blocks a search.
async function freshness(m) {
  let timer;
  await Promise.race([
    Promise.all([checkToken(), checkSource().then(() => isOutdated(m) ? requestUpdate() : null)]),
    new Promise(r => { timer = setTimeout(r, SOURCE_WAIT_MS); })
  ]);
  clearTimeout(timer);
  if (isOutdated(m)) return Date.now() - triggeredAt < TRIGGER_EVERY_MS ? 'updating' : 'outdated';
  if (sourceFailed) return 'unverified';
  return sourceDate ? 'latest' : 'checking';
}

/* ---------- Search ---------- */

function blockOfRow(m, row) {
  let lo = 0, hi = m.blockStart.length - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (m.blockStart[mid] <= row) lo = mid; else hi = mid - 1;
  }
  return lo;
}

// Loads blocks [first..last] with one request for whatever is not cached.
async function loadBlocks(m, first, last) {
  const key = b => m.tag + ':d:' + b;
  const out = [];
  let from = -1, to = -1;
  for (let b = first; b <= last; b++) {
    const hit = cached(key(b));
    out.push(hit);
    if (!hit) { if (from < 0) from = b; to = b; }
  }
  if (from >= 0) {
    const base = m.blockOffset[from];
    const buf = await fetchRange(m.tag, 'devices.bin', base, m.blockOffset[to + 1] - base);
    for (let b = from; b <= to; b++) {
      // Copy: a slice would keep the whole download alive in the cache.
      const part = Buffer.from(buf.subarray(m.blockOffset[b] - base, m.blockOffset[b + 1] - base));
      out[b - first] = part;
      remember(key(b), part);
    }
  }
  return out;
}

// A block is columnar: one entry per key, either an array or, when every row
// has the same value, that single value wrapped as {v: value}.
async function decodeRows(m, buf, wanted) {
  const cols = JSON.parse((await gunzip(buf)).toString('utf8'));
  return wanted.map(i => {
    const row = {};
    for (let k = 0; k < m.keys.length; k++) {
      const c = cols[k];
      row[m.keys[k]] = Array.isArray(c) ? c[i] : c.v;
    }
    return row;
  });
}

async function indexRuns(m, field, value) {
  const key = normKey(value);
  if (!key) return [];
  const b = bucketOf(key);
  const off = m.indexes[field];
  const len = off[b + 1] - off[b];
  if (!len) return [];
  const id = m.tag + ':' + field + ':' + b;
  let buf = cached(id);
  if (!buf) {
    buf = await fetchRange(m.tag, 'index-' + field + '.bin', off[b], len);
    remember(id, buf);
  }
  // Array of [key, gap, count, gap, count...]; gap counts from the previous run's end.
  const entry = JSON.parse((await gunzip(buf)).toString('utf8')).find(e => e[0] === key);
  if (!entry) return [];
  const runs = [];
  let pos = 0;
  for (let i = 1; i < entry.length; i += 2) {
    const start = pos + entry[i];
    pos = start + entry[i + 1];
    runs.push([start, pos]);
  }
  return runs;
}

async function search(q) {
  let m = await getManifest();
  const fresh = freshness(m); // runs alongside the search
  let offset = 0;
  if (q.cursor) {
    const i = q.cursor.lastIndexOf(':');
    const tag = q.cursor.slice(0, i);
    offset = parseInt(q.cursor.slice(i + 1), 10) || 0;
    if (tag !== m.tag) {
      if (!previous || previous.tag !== tag) throw new MirrorError('The data was updated during the search');
      m = previous;
    }
  }

  let runs;
  const range = q.srn ? m.srns.get(normKey(q.srn)) : { start: 0, end: m.rows };
  if (!range) runs = [];
  else if (q.field) {
    runs = (await indexRuns(m, q.field, q.value))
      .map(r => [Math.max(r[0], range.start), Math.min(r[1], range.end)])
      .filter(r => r[0] < r[1]);
  } else runs = [[range.start, range.end]];

  const total = runs.reduce((n, r) => n + r[1] - r[0], 0);
  const maxRows = q.field ? FIELD_PAGE_ROWS : PAGE_ROWS;
  const maxBlocks = q.field ? FIELD_PAGE_BLOCKS : Infinity;

  // Pick this page's rows, grouped by block.
  const picks = [];
  let skip = offset, taken = 0;
  outer: for (const [s, e] of runs) {
    if (skip >= e - s) { skip -= e - s; continue; }
    for (let r = s + skip; r < e; r++) {
      if (taken >= maxRows) break outer;
      let p = picks[picks.length - 1];
      if (!p || r >= m.blockStart[p.block + 1]) {
        if (picks.length >= maxBlocks) break outer;
        p = { block: blockOfRow(m, r), rows: [] };
        picks.push(p);
      }
      p.rows.push(r - m.blockStart[p.block]);
      taken++;
    }
    skip = 0;
  }

  // Neighbouring blocks share a request; the rest go in parallel.
  const groups = [];
  for (const p of picks) {
    const g = groups[groups.length - 1];
    if (g && g[g.length - 1].block + 1 === p.block) g.push(p); else groups.push([p]);
  }
  const parts = new Array(groups.length);
  let nextGroup = 0;
  await Promise.all(Array.from({ length: Math.min(PARALLEL, groups.length) }, async () => {
    while (nextGroup < groups.length) {
      const gi = nextGroup++;
      const g = groups[gi];
      const bufs = await loadBlocks(m, g[0].block, g[g.length - 1].block);
      const rows = [];
      for (let i = 0; i < g.length; i++) rows.push(...await decodeRows(m, bufs[i], g[i].rows));
      parts[gi] = rows;
    }
  }));

  const end = offset + taken;
  return {
    value: [].concat(...parts),
    next: end < total ? m.tag + ':' + end : '',
    total, sourceDate: m.sourceDate, freshness: await fresh, tokenProblem
  };
}

async function status() {
  const m = await getManifest();
  return { freshness: await freshness(m), tokenProblem, sourceDate: m.sourceDate, rows: m.rows, srns: m.srns.size, tag: m.tag };
}

module.exports = { search, status, normKey, bucketOf, FORMAT, BLOCK_ROWS, BUCKETS, INDEX_FIELDS };
