// Turns the official EUDAMED bulk file (eudamed-udi-full.json.gz) into files
// that can be searched with small HTTP range requests. No dependencies.
//
//   node scripts/build-mirror.js <input.json.gz> <outDir> <tag> [sourceDate] [etag]
//
// Output:
//   devices.bin        gzip blocks of up to BLOCK_ROWS rows, one SRN per block,
//                      rows of an SRN are contiguous
//   index-<FIELD>.bin  BUCKETS gzip blocks: normalized value -> row ids
//   manifest.json.gz   SRN list and block sizes (the server keeps it in memory)
//   meta.json          tag, source date and ETag, to skip unchanged days
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { normKey, bucketOf, FORMAT, BLOCK_ROWS, BUCKETS, INDEX_FIELDS } = require('../device-mirror.js');

const [input, outDir, tag, sourceDate, etag] = process.argv.slice(2);
if (!input || !outDir || !tag) { console.error('Usage: build-mirror.js <input> <outDir> <tag> [sourceDate] [etag]'); process.exit(2); }
const MIN_ROWS = Number(process.env.MIN_ROWS || 6000000);
const ALLOW_TRUNCATED = process.env.ALLOW_TRUNCATED === '1'; // samples only

const ROW_PARTS = 128;
const INDEX_PARTS = 64;
const TEXT_FIELDS = ['MF_ACTOR_NAMES', 'ACTOR_ABBREVIATED_NAMES', 'AR_ACTOR_NAMES'];
const tmp = path.join(outDir, 'tmp');
fs.rmSync(tmp, { recursive: true, force: true });
fs.mkdirSync(tmp, { recursive: true });

const t0 = Date.now();
const log = msg => console.log('[' + ((Date.now() - t0) / 1000).toFixed(0) + 's] ' + msg);

// Temp files are appended as independent gzip members to save disk.
class Parts {
  constructor(name, n) {
    this.files = Array.from({ length: n }, (_, i) => path.join(tmp, name + i));
    this.bufs = this.files.map(() => []);
    this.sizes = new Array(n).fill(0);
  }
  add(i, line) {
    this.bufs[i].push(line);
    if ((this.sizes[i] += line.length) > 1 << 20) this.flush(i);
  }
  flush(i) {
    if (!this.bufs[i].length) return;
    fs.appendFileSync(this.files[i], zlib.gzipSync(this.bufs[i].join('\n') + '\n', { level: 1 }));
    this.bufs[i] = []; this.sizes[i] = 0;
  }
  flushAll() { this.files.forEach((_, i) => this.flush(i)); }
  *lines(i) {
    if (!fs.existsSync(this.files[i])) return;
    const buf = zlib.gunzipSync(fs.readFileSync(this.files[i]));
    fs.unlinkSync(this.files[i]);
    let pos = 0, nl;
    while ((nl = buf.indexOf(10, pos)) !== -1) { yield buf.toString('utf8', pos, nl); pos = nl + 1; }
  }
}

// Same text the app shows for these multilingual JSON values.
function plainName(v) {
  if (typeof v !== 'string' || v[0] !== '{') return v;
  try {
    const o = JSON.parse(v);
    return o.textByDefaultLanguage || (o.texts && o.texts[0] && o.texts[0].text) || null;
  } catch (e) { return v; }
}

async function split(parts) {
  let keys = null, textIdx, srnIdx, rows = 0;
  const onLine = line => {
    const o = JSON.parse(line);
    if (!keys) {
      keys = Object.keys(o);
      for (const f of ['MF_SRN', 'MF_NAME', 'TRADE_NAME', 'RISK_CLASS_ID', 'NOMENCLATURE_CODE', ...INDEX_FIELDS]) {
        if (!keys.includes(f)) throw new Error('Field missing in the source: ' + f);
      }
      textIdx = TEXT_FIELDS.map(f => keys.indexOf(f)).filter(i => i >= 0);
      srnIdx = keys.indexOf('MF_SRN');
    }
    const row = keys.map(k => o[k] === undefined ? null : o[k]);
    for (const i of textIdx) row[i] = plainName(row[i]);
    parts.add(bucketOf(normKey(row[srnIdx])) % ROW_PARTS, JSON.stringify(row));
    if (++rows % 1000000 === 0) log(rows + ' rows read');
  };
  const src = fs.createReadStream(input, { highWaterMark: 1 << 20 }).pipe(zlib.createGunzip({ chunkSize: 1 << 20 }));
  let rest = null;
  try {
    for await (let chunk of src) {
      if (rest) chunk = Buffer.concat([rest, chunk]);
      let pos = 0, nl;
      while ((nl = chunk.indexOf(10, pos)) !== -1) {
        if (nl > pos + 1) onLine(chunk.toString('utf8', pos, nl));
        pos = nl + 1;
      }
      rest = chunk.subarray(pos);
    }
    if (rest && rest.length > 1) onLine(rest.toString('utf8'));
  } catch (e) {
    if (!(ALLOW_TRUNCATED && e.code === 'Z_BUF_ERROR')) throw e;
  }
  parts.flushAll();
  return { keys, rows };
}

function writer(file) {
  const fd = fs.openSync(path.join(outDir, file), 'w');
  const sizes = [];
  return {
    sizes,
    block(value) {
      if (value === null) { sizes.push(0); return; }
      const buf = zlib.gzipSync(JSON.stringify(value), { level: 9 });
      fs.writeSync(fd, buf);
      sizes.push(buf.length);
    },
    close() { fs.closeSync(fd); }
  };
}

function column(rows, k) {
  const first = rows[0][k];
  return rows.every(r => r[k] === first) ? { v: first } : rows.map(r => r[k]);
}

const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;

(async () => {
  const rowParts = new Parts('rows', ROW_PARTS);
  const { keys, rows } = await split(rowParts);
  log(rows + ' rows in total');
  if (rows < MIN_ROWS) throw new Error('Only ' + rows + ' rows (expected at least ' + MIN_ROWS + '); refusing to publish');

  const at = f => keys.indexOf(f);
  const srnIdx = at('MF_SRN');
  const order = [at('BASIC_UDI'), at('REFERENCE'), at('PRIMARY_DI')];
  const indexParts = INDEX_FIELDS.map((f, i) => new Parts('idx' + i + '-', INDEX_PARTS));
  const perPart = BUCKETS / INDEX_PARTS;

  const devices = writer('devices.bin');
  const srns = [], srnRows = [];
  let rowId = 0;
  for (let p = 0; p < ROW_PARTS; p++) {
    const groups = new Map();
    for (const line of rowParts.lines(p)) {
      const row = JSON.parse(line);
      const srn = normKey(row[srnIdx]);
      if (!groups.has(srn)) groups.set(srn, []);
      groups.get(srn).push(row);
    }
    for (const srn of [...groups.keys()].sort()) {
      const list = groups.get(srn);
      list.sort((a, b) => {
        for (const k of order) { const c = cmp(String(a[k] || ''), String(b[k] || '')); if (c) return c; }
        return 0;
      });
      srns.push(srn);
      srnRows.push(list.length);
      for (let i = 0; i < list.length; i += BLOCK_ROWS) {
        const slice = list.slice(i, i + BLOCK_ROWS);
        devices.block(keys.map((_, k) => column(slice, k)));
      }
      INDEX_FIELDS.forEach((f, fi) => {
        const k = at(f);
        let key = null, start = 0;
        const emit = end => {
          if (key) indexParts[fi].add(Math.floor(bucketOf(key) / perPart), start + '\t' + (end - start) + '\t' + key);
        };
        for (let i = 0; i < list.length; i++) {
          const nk = normKey(list[i][k]);
          if (nk !== key) { emit(rowId + i); key = nk; start = rowId + i; }
        }
        emit(rowId + list.length);
      });
      rowId += list.length;
      groups.delete(srn);
    }
    if (p % 16 === 15) log('devices ' + (p + 1) + '/' + ROW_PARTS);
  }
  devices.close();
  if (rowId !== rows) throw new Error('Row count mismatch: ' + rowId + ' vs ' + rows);

  const indexBytes = {};
  INDEX_FIELDS.forEach((f, fi) => {
    indexParts[fi].flushAll();
    const out = writer('index-' + f + '.bin');
    for (let p = 0; p < INDEX_PARTS; p++) {
      const maps = Array.from({ length: perPart }, () => new Map());
      for (const line of indexParts[fi].lines(p)) {
        const a = line.indexOf('\t'), b = line.indexOf('\t', a + 1);
        const start = Number(line.slice(0, a)), count = Number(line.slice(a + 1, b)), key = line.slice(b + 1);
        const map = maps[bucketOf(key) - p * perPart];
        let e = map.get(key);
        if (!e) map.set(key, e = { end: 0, out: [key] });
        e.out.push(start - e.end, count);
        e.end = start + count;
      }
      for (const map of maps) out.block(map.size ? [...map.values()].map(e => e.out) : null);
    }
    out.close();
    indexBytes[f] = out.sizes;
    log('index ' + f);
  });

  const date = sourceDate ? new Date(sourceDate).toISOString() : new Date().toISOString();
  fs.writeFileSync(path.join(outDir, 'manifest.json.gz'), zlib.gzipSync(JSON.stringify({
    format: FORMAT, tag, sourceDate: date, rows, blockRows: BLOCK_ROWS, buckets: BUCKETS,
    keys, srns, srnRows, blockBytes: devices.sizes, indexBytes
  }), { level: 9 }));
  fs.writeFileSync(path.join(outDir, 'meta.json'), JSON.stringify({ format: FORMAT, tag, sourceDate: date, etag: etag || '', rows, srns: srns.length }, null, 2));
  fs.rmSync(tmp, { recursive: true, force: true });
  for (const f of fs.readdirSync(outDir)) log(f + ' ' + (fs.statSync(path.join(outDir, f)).size / 1e6).toFixed(1) + ' MB');
})().catch(e => { console.error(e); process.exit(1); });
