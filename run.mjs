// MARS guide worker. Runs in GitHub Actions (see grab.yml). Each daily run is split into many small jobs that run side by side, each on
// a fresh machine of its own:
//   node run.mjs fetch          - (R2 keys) reads the hub's wish list and channel lists from the incoming bucket, scrambles them into
//                                 sealed/wish.enc and tells GitHub which jobs to start (the "plan")
//   node run.mjs grab <name>    - (no R2 keys) one job of the plan: one part of one website, one Gracenote city, or the sports
//                                 schedules; its files and a short report are scrambled into sealed/grabbed.enc
//   node run.mjs upload         - (R2 keys) unscrambles every job's files and puts them into the incoming bucket (only names on the
//                                 wish list, 40 MB each at most)
// Everything passed between the jobs is scrambled (AES-256-GCM) with the ARTIFACT_KEY secret: the run's files can be downloaded by
// other GitHub users for a day, but not read. The grabbers never run where the R2 keys are. The hub checks and rebuilds everything it
// reads, so nothing here is trusted.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { R2Client } from './r2.js';

const env = process.env;
const WORK = path.resolve('work');
const OUT = path.join(WORK, 'out');
const SEALED = path.resolve('sealed');
const log = (...a) => console.log(new Date().toISOString(), ...a);
const listFile = path.join(WORK, 'list.json');
const readList = () => { try { return JSON.parse(fs.readFileSync(listFile, 'utf8')); } catch { return null; } };
const local = (key) => path.join(WORK, key.replace(/^.*\//, '')); // "wanted/x.xml" -> work/x.xml
const outFile = (key) => path.join(OUT, key.replace(/^out\//, '')); // "out/x.xml.gz" -> work/out/x.xml.gz
const SAFE = /^(wanted|out)\/[a-z0-9._-]{1,100}$/i;
const NAME = /^[a-z0-9._-]{1,80}$/i;
const started = Date.now();
const minutesLeft = () => Number(env.MAX_MINUTES || 330) - (Date.now() - started) / 60000;

// (2026-12-30) R2 sometimes refuses one request (run #599 stopped on it): a refused or broken request is tried again after 5, 15 and
// 30 seconds. A wrong key (HTTP 400/401/403/404) is not tried again: it would only fail the same way.
const RETRY_WAITS = (env.R2_RETRY_WAITS || '5,15,30').split(',').map(Number).filter((n) => n >= 0);
export async function retried(what, fn, waits = RETRY_WAITS, sleep = (s) => new Promise((r) => setTimeout(r, s * 1000))) {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (err) {
      const status = Number((/HTTP (\d{3})/.exec(err.message) || [])[1]);
      if (i >= waits.length || [400, 401, 403, 404].includes(status)) throw err;
      log(`${what}: ${err.message.slice(0, 200)}; trying again in ${waits[i]} s`);
      await sleep(waits[i]);
    }
  }
}
function bucket() {
  for (const k of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY']) if (!env[k]) throw new Error(`The secret ${k} is not set in this repository`);
  const c = new R2Client({ accountId: env.R2_ACCOUNT_ID, accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY, bucket: env.R2_BUCKET || 'mars-epg-incoming' });
  return { get: (key) => retried(`R2 GET ${key}`, () => c.get(key)), put: (key, body, o) => retried(`R2 PUT ${key}`, () => c.put(key, body, o)) };
}

// ---------- scrambling between the jobs ----------
// One file holds all of a job's files: "MARS1" + 12 bytes iv + 16 bytes tag + AES-256-GCM of (gzip of a list of [name, base64]).
function sealKey() {
  const k = env.ARTIFACT_KEY || '';
  if (k.length < 20) throw new Error('The secret ARTIFACT_KEY is not set in this repository (at least 20 characters): nothing is sent unscrambled');
  return crypto.scryptSync(k, 'mars-worker-artifacts-v1', 32);
}
function filesOf(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = path.join(dir, d.name);
    return d.isDirectory() ? filesOf(p, base) : [[path.relative(base, p).split(path.sep).join('/'), p]];
  });
}
export function seal(dir, file, skip = () => false) {
  const items = filesOf(dir).filter(([rel]) => !skip(rel)).map(([rel, p]) => [rel, fs.readFileSync(p).toString('base64')]);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', sealKey(), iv);
  const body = Buffer.concat([c.update(zlib.gzipSync(JSON.stringify(items))), c.final()]);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.concat([Buffer.from('MARS1'), iv, c.getAuthTag(), body]));
  return items.length;
}
export function unseal(file, dir) {
  const buf = fs.readFileSync(file);
  if (buf.subarray(0, 5).toString() !== 'MARS1') throw new Error(`${path.basename(file)} is not a scrambled MARS file`);
  const d = crypto.createDecipheriv('aes-256-gcm', sealKey(), buf.subarray(5, 17));
  d.setAuthTag(buf.subarray(17, 33));
  const items = JSON.parse(zlib.gunzipSync(Buffer.concat([d.update(buf.subarray(33)), d.final()])).toString('utf8'));
  for (const [rel, b64] of items) {
    if (!/^[a-z0-9._/-]{1,200}$/i.test(rel) || rel.split('/').some((s) => s === '..' || s === '')) continue;
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, Buffer.from(b64, 'base64'));
  }
  return items.length;
}

// ---------- helpers ----------
/** Runs a program, shows its output and gives it back: { code, text } (the text: at most the last 20 MB). */
function run(cmd, args, { cwd, minutes }) {
  return new Promise((resolve) => {
    log('run', cmd, args.join(' '));
    const p = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    const take = (b) => { process.stdout.write(b); text += b.toString(); if (text.length > 20e6) text = text.slice(-10e6); };
    p.stdout.on('data', take); p.stderr.on('data', take);
    const timer = setTimeout(() => { log(`stopped after ${Math.round(minutes)} minutes`); p.kill('SIGTERM'); }, Math.max(1, minutes) * 60000);
    p.on('error', (e) => { log('could not start:', e.message); clearTimeout(timer); resolve({ code: 1, text }); });
    p.on('exit', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, text }); });
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function keep(file, key) {
  if (!fs.existsSync(file) || fs.statSync(file).size < 300) { log(`nothing usable for ${key}`); return false; }
  let buf = fs.readFileSync(file);
  if (!(buf[0] === 0x1f && buf[1] === 0x8b)) buf = zlib.gzipSync(buf, { level: 9 });
  fs.writeFileSync(outFile(key), buf);
  log(`${key}: ${Math.round(buf.length / 1024)} KB`);
  return true;
}
const readXml = (file) => { if (!fs.existsSync(file)) return ''; const b = fs.readFileSync(file); return (b[0] === 0x1f && b[1] === 0x8b ? zlib.gunzipSync(b) : b).toString('utf8'); };
const blocksOf = (xml, tag) => xml.match(new RegExp(`<${tag}\\b[\\s\\S]*?</${tag}>`, 'g')) || [];
/** The ids of the channels that have programmes in an XMLTV text. */
const withProgrammes = (xml) => new Set([...xml.matchAll(/<programme\b[^>]*\bchannel="([^"]*)"/g)].map((m) => m[1]));
/** One XMLTV file from several (all channels, then all programmes). */
function mergeXml(files, out) {
  const texts = files.map(readXml).filter(Boolean);
  const ch = new Map();
  for (const t of texts) for (const b of blocksOf(t, 'channel')) { const id = (b.match(/\bid="([^"]*)"/) || [])[1]; if (id && !ch.has(id)) ch.set(id, b); }
  const progs = texts.flatMap((t) => blocksOf(t, 'programme'));
  fs.writeFileSync(out, `<?xml version="1.0" encoding="UTF-8"?>\n<tv>\n${[...ch.values()].join('\n')}\n${progs.join('\n')}\n</tv>\n`);
}
function report(name, data) {
  fs.writeFileSync(outFile(`out/report-${name}.json`), JSON.stringify({ name, ...data, minutes: Math.round((Date.now() - started) / 60000) }));
  log('report', JSON.stringify(data));
}

// ---------- the jobs ----------
async function fetchWishList() {
  const r2 = bucket();
  sealKey(); // fails early when the scrambling key is missing
  const raw = await r2.get('wanted/list.json');
  const plan = [];
  if (!raw) log('no wish list yet (the hub writes it once a day)');
  const list = raw ? JSON.parse(raw.toString('utf8')) : {};
  fs.mkdirSync(WORK, { recursive: true });
  fs.writeFileSync(listFile, JSON.stringify(list));
  const daily = env.MODE !== 'sports';
  if (daily) {
    for (const p of list.iptv?.parts || []) {
      if (!SAFE.test(p.channels) || !SAFE.test(p.out) || !NAME.test(p.name)) continue;
      const buf = await r2.get(p.channels);
      if (!buf) continue;
      fs.writeFileSync(local(p.channels), buf);
      plan.push({ name: p.name, kind: 'iptv' });
    }
    for (const l of list.gracenote?.lineups || []) if (SAFE.test(l.out) && NAME.test(`gn-${l.slug}`)) plan.push({ name: `gn-${l.slug}`, kind: 'gracenote' });
  }
  if (list.sports && SAFE.test(list.sports.out || '')) plan.push({ name: 'sports', kind: 'sports' });
  if (!plan.length) plan.push({ name: 'nothing', kind: 'none' }); // GitHub refuses an empty plan
  seal(WORK, path.join(SEALED, 'wish.enc'));
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `plan=${JSON.stringify(plan)}\n`);
  log(`wish list from ${list.updated || '-'}: ${plan.length} jobs (${plan.filter((p) => p.kind === 'iptv').length} website parts, ${plan.filter((p) => p.kind === 'gracenote').length} Gracenote cities)`);
}

// ---------- Xumo (own grabber) ----------
// The iptv-org Xumo grabber finds a channel by its place in Xumo's list ("offset#channelId"); Xumo reorders that list, so most channels
// came back empty. This reads Xumo's whole guide page by page instead (a few dozen requests for every channel and day) and keeps the
// wanted channels by their Xumo id, wherever they are in the list now.
const XUMO = 'https://valencia-app-mds.xumo.com/v2';
const xmlEsc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const xmltvTime = (ms) => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 14) + ' +0000';
async function getJson(url, totals) {
  for (let i = 0; i < 3; i++) {
    totals.requests++;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30000), headers: { accept: 'application/json' } });
      if (res.status === 429) { totals.refused++; await sleep(30000 * (i + 1)); continue; }
      if (!res.ok) { totals.otherErrors++; return null; }
      return await res.json();
    } catch { totals.otherErrors++; await sleep(5000); }
  }
  return null;
}
export async function grabXumo(list, part, { base = XUMO, delayMs = 700, days: daysWanted } = {}) {
  const wanted = (fs.readFileSync(local(part.channels), 'utf8').match(/<channel\b[^>]*>[\s\S]*?<\/channel>/g) || []);
  const byXumoId = new Map();
  for (const line of wanted) {
    const siteId = (line.match(/\bsite_id="([^"]*)"/) || [])[1] || '';
    const xid = (line.match(/\bxmltv_id="([^"]*)"/) || [])[1];
    const name = (line.match(/>([\s\S]*?)<\/channel>/) || [])[1] || xid;
    const xumoId = siteId.includes('#') ? siteId.split('#')[1] : siteId;
    if (xumoId && xid) byXumoId.set(String(xumoId), { xid, name, progs: new Map() });
  }
  const days = Number(daysWanted) || Number(list.iptv?.days) || 2;
  const totals = { asked: wanted.length, requests: 0, empty: 0, refused: 0, otherErrors: 0, passes: 1 };
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  for (let d = 0; d < days && minutesLeft() > 10; d++) {
    const day = new Date(today.getTime() + d * 86400000).toISOString().slice(0, 10).replace(/-/g, '');
    for (let offset = 0; offset <= 2000; offset += 50) {
      let any = false;
      for (let page = 0; page < 4; page++) {
        const data = await getJson(`${base}/epg/10006/${day}/${page}.json?f=asset.title&f=asset.descriptions&limit=50&offset=${offset}`, totals);
        await sleep(delayMs);
        const chans = Array.isArray(data?.channels) ? data.channels : [];
        if (page === 0 && !chans.length) break;
        any = true;
        for (const c of chans) {
          const w = byXumoId.get(String(c.channelId));
          if (!w || !Array.isArray(c.schedule)) continue;
          for (const it of c.schedule) {
            const a = data.assets?.[it.assetId];
            const s = Date.parse(it.start); const e = Date.parse(it.end);
            if (!a?.title || !(e > s)) continue;
            w.progs.set(s, { s, e, title: a.title, sub: a.episodeTitle || '', desc: a.descriptions?.medium || a.descriptions?.small || a.descriptions?.tiny || '' });
          }
        }
      }
      if (!any) break; // past the end of Xumo's list
    }
  }
  const chans = [...byXumoId.values()];
  totals.empty = chans.filter((c) => !c.progs.size).length;
  const out = [`<?xml version="1.0" encoding="UTF-8"?>\n<tv generator-info-name="MARS worker xumo">`];
  for (const c of chans) if (c.progs.size) out.push(`<channel id="${xmlEsc(c.xid)}"><display-name>${c.name}</display-name></channel>`);
  for (const c of chans) {
    for (const p of [...c.progs.values()].sort((a, b) => a.s - b.s)) {
      out.push(`<programme start="${xmltvTime(p.s)}" stop="${xmltvTime(p.e)}" channel="${xmlEsc(c.xid)}"><title>${xmlEsc(p.title)}</title>`
        + (p.sub ? `<sub-title>${xmlEsc(p.sub)}</sub-title>` : '') + (p.desc ? `<desc>${xmlEsc(p.desc)}</desc>` : '') + '</programme>');
    }
  }
  out.push('</tv>\n');
  const merged = path.join(WORK, `${part.name}.xml`);
  fs.writeFileSync(merged, out.join('\n'));
  keep(merged, part.out);
  report(part.name, { list: list.updated, site: part.site, ...totals, withProgrammes: chans.length - totals.empty, delayMs, grabber: 'mars-xumo' });
  return { channels: chans.length, withProgrammes: chans.length - totals.empty, requests: totals.requests };
}

// Websites whose iptv-org grabber is replaced by one of ours.
const OWN_GRABBERS = { 'xumo.tv': grabXumo };

/** One part of one website. A polite pace; channels refused with "too many requests" are asked again later, slower. */
async function grabIptv(list, part) {
  if (OWN_GRABBERS[part.site]) return OWN_GRABBERS[part.site](list, part);
  const pace = { maxConnections: 1, delayMs: 1500, timeoutMs: 30000, retries: 2, retryWaitMinutes: 10, ...(list.iptv?.pace || {}), ...(list.iptv?.paceBySite?.[part.site] || {}) };
  const epgDir = path.resolve(env.EPG_DIR || 'epg');
  const channelsFile = local(part.channels);
  const wanted = (fs.readFileSync(channelsFile, 'utf8').match(/<channel\b[^>]*>[\s\S]*?<\/channel>/g) || []);
  const idOf = (line) => (line.match(/\bxmltv_id="([^"]*)"/) || [])[1];
  const done = [];
  let todo = wanted;
  let delay = Number(pace.delayMs) || 0;
  const totals = { asked: wanted.length, requests: 0, empty: 0, refused: 0, otherErrors: 0, passes: 0 };
  for (let pass = 0; pass <= Number(pace.retries) && todo.length; pass++) {
    if (pass) { log(`${todo.length} channels again in ${pace.retryWaitMinutes} minutes, slower`); await sleep(Number(pace.retryWaitMinutes) * 60000); delay *= 3; }
    const left = minutesLeft() - 5;
    if (left < 10) { log('out of time'); break; }
    const file = path.join(WORK, `pass${pass}.channels.xml`);
    fs.writeFileSync(file, `<?xml version="1.0" encoding="UTF-8"?>\n<channels>\n${todo.join('\n')}\n</channels>\n`);
    const xml = path.join(WORK, `pass${pass}.xml`);
    const args = ['run', 'grab', '--', `--channels=${file}`, `--output=${xml}`, `--maxConnections=${Number(pace.maxConnections) || 1}`,
      `--delay=${delay}`, `--timeout=${Number(pace.timeoutMs) || 30000}`];
    if (Number(list.iptv?.days) > 0) args.push(`--days=${Number(list.iptv.days)}`);
    const { text } = await run('npm', args, { cwd: epgDir, minutes: left });
    totals.passes++;
    totals.requests += (text.match(/^\S*\s+\[\d+\/\d+\]/gm) || []).length;
    totals.empty += (text.match(/\(0 programs\)/g) || []).length;
    const refused = (text.match(/ERR: [^\n]*status code 429/g) || []).length;
    totals.refused += refused;
    totals.otherErrors += (text.match(/ERR: /g) || []).length - refused;
    if (!fs.existsSync(xml)) continue;
    done.push(xml);
    if (!refused) break; // only "too many requests" is worth asking again
    const got = withProgrammes(done.map(readXml).join('\n'));
    todo = wanted.filter((w) => !got.has(idOf(w)));
  }
  const merged = path.join(WORK, `${part.name}.xml`);
  mergeXml(done, merged);
  const got = withProgrammes(readXml(merged));
  keep(merged, part.out);
  report(part.name, { list: list.updated, site: part.site, ...totals, withProgrammes: wanted.filter((w) => got.has(idOf(w))).length, delayMs: Number(pace.delayMs) || 0 });
}

const confFile = (basedir) => path.join(basedir, 'conf', 'gracenote2epg.xml');
function detailsOff(basedir) {
  // fewer requests: no per-show / per-film detail pages (those are what Gracenote refuses first)
  const conf = confFile(basedir);
  if (!fs.existsSync(conf)) return false;
  const before = fs.readFileSync(conf, 'utf8');
  const after = before.replace(/(<setting id="(?:xdetails|xdesc)">)[^<]*(<\/setting>)/g, '$1false$2');
  if (after !== before) fs.writeFileSync(conf, after);
  return true;
}

// gracenote2epg 2.0.0's own settings file (schema version 9), with show details off. It only makes its file during a full run (with
// details on), so the worker writes it first.
const GN_CONF = (code, days) => `<?xml version="1.0" encoding="utf-8"?>
<settings version="9">
  <setting id="zipcode">${code}</setting>
  <setting id="lineupid">auto</setting>
  <setting id="days">${days}</setting>
  <setting id="slist"></setting>
  <setting id="stitle">false</setting>
  <setting id="xdetails">false</setting>
  <setting id="xdesc">false</setting>
  <setting id="langdetect">false</setting>
  <setting id="epgenre">3</setting>
  <setting id="epicon">1</setting>
  <setting id="tvhoff">true</setting>
  <setting id="tvhurl">127.0.0.1</setting>
  <setting id="tvhport">9981</setting>
  <setting id="tvhmatch">true</setting>
  <setting id="chmatch">true</setting>
  <setting id="usern"></setting>
  <setting id="passw"></setting>
  <setting id="redays">7</setting>
  <setting id="refresh">48</setting>
  <setting id="logrotate">true</setting>
  <setting id="relogs">30</setting>
  <setting id="rexmltv">7</setting>
  <setting id="reconf">10</setting>
  <setting id="dlworkers">auto</setting>
  <setting id="dlthreshold">auto</setting>
  <imagesources>
    <source status="enabled">https://tmsimg.fancybits.co/assets</source>
    <source status="disabled">https://www.tvtv.ca/gn/pi/assets</source>
    <source status="disabled">https://zap2it.tmsimg.com/assets</source>
    <source status="disabled">https://dshm.tmsimg.com/assets</source>
  </imagesources>
</settings>
`;

/** One Gracenote city: its settings file is written first, so show details are off from the very first request. */
async function grabGracenote(list, l) {
  const g = list.gracenote || {};
  const basedir = path.join(WORK, 'gn');
  const where = l.zip ? ['--zip', String(l.zip)] : ['--postal', String(l.postal)];
  fs.mkdirSync(path.join(basedir, 'conf'), { recursive: true });
  if (!fs.existsSync(confFile(basedir))) fs.writeFileSync(confFile(basedir), GN_CONF(String(l.zip || l.postal).replace(/[^A-Za-z0-9 ]/g, ''), Number(g.days) || 7));
  if (!detailsOff(basedir)) log('no settings file: show details may be on');
  const xml = path.join(WORK, `gn-${l.slug}.xml`);
  const { code } = await run('gracenote2epg', ['--basedir', basedir, '--days', String(Number(g.days) || 7), ...where, '--output', xml, '--quiet'],
    { cwd: WORK, minutes: Math.min(Number(g.minutes) || 240, minutesLeft() - 5) });
  const text = readXml(xml);
  let refused = 0;
  const logDir = path.join(basedir, 'log');
  if (fs.existsSync(logDir)) for (const f of fs.readdirSync(logDir)) refused += (fs.readFileSync(path.join(logDir, f), 'utf8').match(/HTTP 429/g) || []).length;
  keep(xml, l.out);
  report(`gn-${l.slug}`, { city: l.label, exit: code, channels: blocksOf(text, 'channel').length, withProgrammes: withProgrammes(text).size,
    programmes: (text.match(/<programme\b/g) || []).length, refused });
}

// Sports schedules (ESPN's public scoreboards refuse cloud servers like the hub's, but answer GitHub's machines): yesterday, today and
// tomorrow of each league, only the "events" part, as one file. The hub turns it into the schedules every editor reads.
const LEAGUES = [['nfl', 'football/nfl'], ['ncaaf', 'football/college-football'], ['nba', 'basketball/nba'], ['wnba', 'basketball/wnba'],
  ['ncaab', 'basketball/mens-college-basketball'], ['mlb', 'baseball/mlb'], ['nhl', 'hockey/nhl'], ['mls', 'soccer/usa.1'], ['epl', 'soccer/eng.1'],
  ['laliga', 'soccer/esp.1'], ['ucl', 'soccer/uefa.champions'], ['ufc', 'mma/ufc'], ['f1', 'racing/f1']];
async function grabSports(list) {
  const s = list.sports;
  if (!s || !SAFE.test(s.out || '')) return log('no sports on the wish list');
  const now = Date.now();
  const days = [-1, 0, 1].map((d) => new Date(now - 5 * 3600000 + d * 86400000).toISOString().slice(0, 10).replace(/-/g, ''));
  const leagues = {};
  let ok = 0;
  for (const [key, p] of LEAGUES) {
    leagues[key] = [];
    for (const day of days) {
      try {
        const res = await fetch(`https://site.api.espn.com/apis/site/v2/sports/${p}/scoreboard?dates=${day}`, { signal: AbortSignal.timeout(15000) });
        if (!res.ok) { log(`${key} ${day}: HTTP ${res.status}`); continue; }
        leagues[key].push(...((await res.json())?.events || []));
        ok++;
      } catch (err) { log(`${key} ${day}: ${err.message}`); }
      await sleep(300);
    }
  }
  if (!ok) return log('no schedules could be read');
  fs.writeFileSync(outFile(s.out), zlib.gzipSync(JSON.stringify({ fetched: new Date(now).toISOString(), leagues }), { level: 9 }));
  log(`sports: ${ok} of ${LEAGUES.length * days.length} scoreboards read`);
}

async function grab(name) {
  if (!NAME.test(name || '')) throw new Error('usage: node run.mjs grab <job name>');
  unseal(path.join(SEALED, 'wish.enc'), WORK);
  fs.mkdirSync(OUT, { recursive: true });
  const list = readList() || {};
  const part = (list.iptv?.parts || []).find((p) => p.name === name);
  const city = (list.gracenote?.lineups || []).find((l) => `gn-${l.slug}` === name);
  if (part) await grabIptv(list, part);
  else if (city) await grabGracenote(list, city);
  else if (name === 'sports') await grabSports(list);
  else log(`nothing to do for ${name}`);
  const n = seal(OUT, path.join(SEALED, 'grabbed.enc'));
  log(`${n} files scrambled for the upload`);
}

async function upload() {
  unseal(path.join(SEALED, 'wish.enc'), WORK);
  const list = readList();
  if (!list) return log('nothing to upload');
  fs.mkdirSync(OUT, { recursive: true });
  // every job's scrambled file (downloaded as sealed/grabbed-<name>/grabbed.enc)
  for (const [rel, p] of filesOf(SEALED)) {
    if (!rel.endsWith('/grabbed.enc')) continue;
    try { unseal(p, OUT); } catch (err) { log(`${rel}: ${err.message}`); }
  }
  const names = [...(list.iptv?.parts || []).map((p) => p.name), ...(list.gracenote?.lineups || []).map((l) => `gn-${l.slug}`)].filter((n) => NAME.test(n));
  const allowed = new Set([...(list.iptv?.parts || []).map((p) => p.out), ...(list.gracenote?.lineups || []).map((l) => l.out), list.sports?.out,
    ...names.map((n) => `out/report-${n}.json`)].filter((k) => SAFE.test(k || '')));
  const r2 = bucket();
  let n = 0; const failed = [];
  // the reports first: the hub reads a part's report to know which wish list it was grabbed from
  for (const k of [...allowed].sort((a, b) => Number(b.includes('/report-')) - Number(a.includes('/report-')))) {
    const f = outFile(k);
    if (!fs.existsSync(f) || !fs.statSync(f).isFile()) continue;
    if (fs.statSync(f).size > 40e6) { log(`${k} is over 40 MB: not sent`); continue; }
    // (2026-12-30) one file that still fails no longer stops the others; the run is marked failed at the end
    try { await r2.put(k, fs.readFileSync(f), { contentType: k.endsWith('.json') ? 'application/json' : 'application/gzip', cacheControl: 'no-cache' }); n++; }
    catch (err) { failed.push(k); log(`${k} not sent: ${err.message.slice(0, 200)}`); }
  }
  log(`${n} files uploaded`);
  if (failed.length) throw new Error(`${failed.length} files could not be sent: ${failed.slice(0, 5).join(', ')}`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const mode = process.argv[2];
  const jobs = { fetch: fetchWishList, grab: () => grab(process.argv[3]), upload };
  if (!jobs[mode]) { console.error('usage: node run.mjs fetch | grab <name> | upload'); process.exit(2); }
  fs.mkdirSync(OUT, { recursive: true });
  jobs[mode]().catch((err) => { console.error(err.message); process.exit(1); });
}
