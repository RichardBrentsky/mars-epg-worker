// MARS guide worker. Runs in GitHub Actions (see grab.yml) and does four things, each in a job of its own (a fresh machine each):
//   node run.mjs fetch      - (has the R2 keys) reads the hub's wish list and channel lists from the incoming bucket into work/
//   node run.mjs iptv       - (no keys)   runs the iptv-org grabbers for those channels into work/out/
//   node run.mjs gracenote  - (no keys)   runs gracenote2epg for this run's lineups into work/out/
//   node run.mjs upload     - (has the R2 keys) puts work/out/*.xml.gz into the incoming bucket (only names on the wish list, 40 MB each
//                             at most); its job starts from a fresh copy of this repository and gets the grabbed files only as data
// The grabbers never run where the keys are. The hub checks and rebuilds everything it reads, so nothing here is trusted.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { R2Client } from './r2.js';

const env = process.env;
const WORK = path.resolve('work');
const OUT = path.join(WORK, 'out');
const log = (...a) => console.log(new Date().toISOString(), ...a);
const listFile = path.join(WORK, 'list.json');
const readList = () => { try { return JSON.parse(fs.readFileSync(listFile, 'utf8')); } catch { return null; } };
const local = (key) => path.join(WORK, key.replace(/^.*\//, '')); // "wanted/x.xml" -> work/x.xml
const outFile = (key) => path.join(OUT, key.replace(/^out\//, '')); // "out/x.xml.gz" -> work/out/x.xml.gz
const SAFE = /^(wanted|out)\/[a-z0-9._-]{1,100}$/i;

function bucket() {
  for (const k of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY']) if (!env[k]) throw new Error(`The secret ${k} is not set in this repository`);
  return new R2Client({ accountId: env.R2_ACCOUNT_ID, accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY, bucket: env.R2_BUCKET || 'mars-epg-incoming' });
}

function run(cmd, args, { cwd, minutes }) {
  return new Promise((resolve) => {
    log('run', cmd, args.join(' '));
    const p = spawn(cmd, args, { cwd, stdio: 'inherit' });
    const timer = setTimeout(() => { log(`stopped after ${minutes} minutes`); p.kill('SIGTERM'); }, minutes * 60000);
    p.on('error', (e) => { log('could not start:', e.message); clearTimeout(timer); resolve(1); });
    p.on('exit', (code) => { clearTimeout(timer); resolve(code ?? 1); });
  });
}

function keep(file, key) {
  if (!fs.existsSync(file) || fs.statSync(file).size < 300) { log(`nothing usable for ${key}`); return false; }
  let buf = fs.readFileSync(file);
  if (!(buf[0] === 0x1f && buf[1] === 0x8b)) buf = zlib.gzipSync(buf, { level: 9 });
  fs.writeFileSync(outFile(key), buf);
  log(`${key}: ${Math.round(buf.length / 1024)} KB`);
  return true;
}

async function fetchWishList() {
  const r2 = bucket();
  const raw = await r2.get('wanted/list.json');
  if (!raw) { fs.writeFileSync(listFile, '{}'); log('no wish list yet (the hub writes it once a day)'); return; }
  fs.writeFileSync(listFile, raw);
  const list = JSON.parse(raw.toString('utf8'));
  for (const s of list.iptv?.sites || []) {
    if (!SAFE.test(s.channels)) continue;
    const buf = await r2.get(s.channels);
    if (buf) fs.writeFileSync(local(s.channels), buf);
  }
  log(`wish list from ${list.updated}: ${(list.iptv?.sites || []).length} sites, ${(list.gracenote?.lineups || []).length} lineups`);
}

async function grabIptv() {
  const list = readList();
  const sites = list?.iptv?.sites || [];
  if (!sites.length) return log('no sites to grab');
  const epgDir = path.resolve(env.EPG_DIR || 'epg');
  const deadline = Date.now() + Number(env.MAX_MINUTES || 300) * 60000;
  const day = Math.floor(Date.now() / 86400000);
  const order = sites.map((_, i) => sites[(i + day) % sites.length]); // a different site goes first each day
  for (const s of order) {
    const left = Math.floor((deadline - Date.now()) / 60000);
    if (left < 10) { log('out of time for today'); break; }
    if (!SAFE.test(s.channels) || !SAFE.test(s.out) || !fs.existsSync(local(s.channels))) continue;
    const xml = path.join(WORK, `${path.basename(s.out, '.xml.gz')}.xml`);
    await run('npm', ['run', 'grab', '--', `--channels=${local(s.channels)}`, `--output=${xml}`, `--days=${Number(list.iptv.days) || 3}`,
      `--maxConnections=${Number(list.iptv.maxConnections) || 1}`, `--timeout=${Number(list.iptv.timeoutMs) || 30000}`],
    { cwd: epgDir, minutes: Math.min(Number(list.iptv.minutesPerSite) || 90, left) });
    keep(xml, s.out);
  }
}

function quietDetails(basedir) {
  // fewer requests: no per-programme detail downloads (series / episode details)
  const conf = path.join(basedir, 'conf', 'gracenote2epg.xml');
  if (!fs.existsSync(conf)) return;
  const before = fs.readFileSync(conf, 'utf8');
  const after = before.replace(/(<setting id="(?:xdetails|xdesc)">)\s*true\s*(<\/setting>)/g, '$1false$2');
  if (after !== before) fs.writeFileSync(conf, after);
}

async function grabGracenote() {
  const g = readList()?.gracenote;
  const lineups = g?.lineups || [];
  if (!lineups.length) return log('no lineups');
  const per = Math.max(1, Number(g.perSlot) || 3);
  const rounds = Math.ceil(lineups.length / per);
  const slot = Math.floor(Date.now() / ((Number(g.slotHours) || 6) * 3600000));
  const batch = lineups.filter((_, i) => i % rounds === slot % rounds);
  const basedir = path.join(WORK, 'gn');
  fs.mkdirSync(basedir, { recursive: true });
  for (const l of batch) {
    if (!SAFE.test(l.out)) continue;
    quietDetails(basedir);
    const xml = path.join(WORK, `${path.basename(l.out, '.xml.gz')}.xml`);
    const where = l.zip ? ['--zip', String(l.zip)] : ['--postal', String(l.postal)];
    await run('gracenote2epg', ['--basedir', basedir, '--days', String(Number(g.days) || 7), ...where, '--output', xml, '--quiet'], { cwd: WORK, minutes: 20 });
    keep(xml, l.out);
  }
}

// Sports schedules (ESPN's public scoreboards refuse cloud servers like the hub's, but answer GitHub's machines): yesterday, today and
// tomorrow of each league, only the "events" part, as one file. The hub turns it into the schedules every editor reads.
const LEAGUES = [['nfl', 'football/nfl'], ['ncaaf', 'football/college-football'], ['nba', 'basketball/nba'], ['wnba', 'basketball/wnba'],
  ['ncaab', 'basketball/mens-college-basketball'], ['mlb', 'baseball/mlb'], ['nhl', 'hockey/nhl'], ['mls', 'soccer/usa.1'], ['epl', 'soccer/eng.1'],
  ['laliga', 'soccer/esp.1'], ['ucl', 'soccer/uefa.champions'], ['ufc', 'mma/ufc'], ['f1', 'racing/f1']];
async function grabSports() {
  const s = readList()?.sports;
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
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  if (!ok) return log('no schedules could be read');
  fs.writeFileSync(outFile(s.out), zlib.gzipSync(JSON.stringify({ fetched: new Date(now).toISOString(), leagues }), { level: 9 }));
  log(`sports: ${ok} of ${LEAGUES.length * days.length} scoreboards read`);
}

async function upload() {
  const list = readList();
  if (!list) return log('nothing to upload');
  const allowed = new Set([...(list.iptv?.sites || []).map((s) => s.out), ...(list.gracenote?.lineups || []).map((l) => l.out), list.sports?.out].filter((k) => SAFE.test(k || '')));
  const r2 = bucket();
  let n = 0;
  for (const k of allowed) {
    const f = outFile(k);
    if (!fs.existsSync(f) || !fs.statSync(f).isFile()) continue;
    if (fs.statSync(f).size > 40e6) { log(`${k} is over 40 MB: not sent`); continue; }
    await r2.put(k, fs.readFileSync(f), { contentType: 'application/gzip', cacheControl: 'no-cache' });
    n++;
  }
  log(`${n} guide files uploaded`);
}

const mode = process.argv[2];
const jobs = { fetch: fetchWishList, iptv: grabIptv, gracenote: grabGracenote, sports: grabSports, upload };
if (!jobs[mode]) { console.error('usage: node run.mjs fetch|iptv|gracenote|sports|upload'); process.exit(2); }
fs.mkdirSync(OUT, { recursive: true });
jobs[mode]().catch((err) => { console.error(err.message); process.exit(1); });
