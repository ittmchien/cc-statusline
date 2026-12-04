#!/usr/bin/env node
// Claude Code status line — Node.js port of statusline-command.sh
// Renders a 3-4 line status block from JSON received on stdin.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync, spawn } = require('child_process');

// ---------- Read stdin ----------
let raw = '';
try { raw = fs.readFileSync(0, 'utf8'); } catch (_) {}
let data = {};
try { data = JSON.parse(raw || '{}'); } catch (_) {}

// ---------- Toggle/config file (flip live via toggle.sh / the /sl slash
// command — no restart needed since this whole script re-runs every
// refreshInterval). Booleans use `enabled()`, numeric intervals use
// `configNumber()`; both check this file first, then an env var, then
// the hardcoded default.
const TOGGLE_FILE = path.join(os.homedir(), '.claude', 'cc-statusline-toggles.json');
let toggleState = {};
try { toggleState = JSON.parse(fs.readFileSync(TOGGLE_FILE, 'utf8')); } catch (_) {}

function enabled(key, envVar) {
  if (Object.prototype.hasOwnProperty.call(toggleState, key)) return toggleState[key] !== false;
  return process.env[envVar] !== '0' && process.env[envVar] !== 'false';
}

function configNumber(key, envVar, defaultVal) {
  if (typeof toggleState[key] === 'number') return toggleState[key];
  const fromEnv = parseInt(process.env[envVar], 10);
  return Number.isFinite(fromEnv) ? fromEnv : defaultVal;
}

// ---------- ANSI helpers ----------
const N = '\x1b[0m';
const D = '\x1b[38;5;250m';
const C = '\x1b[36m';
const B = '\x1b[38;2;230;120;80m'; // warm orange/coral
const SL_YELLOW = '\x1b[33m';
const SL_GIT = '\x1b[38;5;197m';

// Feature: truecolor SGR from an [r,g,b] triple — used by model-tier, effort,
// and ultracode-shimmer coloring below.
function rgb([r, g, b]) { return `\x1b[38;2;${r};${g};${b}m`; }

// Smooth RGB gradient: 0→green(0,200,0), 50→yellow(230,230,0), 100→red(230,0,0)
function pctColor(pct, mode = 'fg') {
  let p = Math.max(0, Math.min(100, Math.floor(parseFloat(pct) || 0)));
  let r, g;
  if (p <= 50) {
    r = (p * 23 / 5) | 0;
    g = 200 + ((p * 3 / 5) | 0);
  } else {
    r = 230;
    g = 230 - (((p - 50) * 23 / 5) | 0);
  }
  const sgr = mode === 'bg' ? 48 : 38;
  return `\x1b[${sgr};2;${r};${g};0m`;
}

// Progress bar using Unicode block elements for sub-character precision.
const LIGHT_GRAY = '\x1b[38;5;247m';
const BLOCK_CHARS = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉'];
const BAR_WIDTH = configNumber('barWidth', 'CC_SL_BAR_WIDTH', 10);

function progressBar(pct, width = BAR_WIDTH) {
  const progress = Math.max(0, Math.min(1, (parseFloat(pct) || 0) / 100));
  const wholeWidth = Math.floor(progress * width);
  const remainderWidth = (progress * width) % 1;
  const partIndex = Math.floor(remainderWidth * 8);
  const partChar = BLOCK_CHARS[partIndex];
  const emptyWidth = width - wholeWidth - (partChar ? 1 : 0);

  const fillColor = pctColor(pct);
  const filled = '█'.repeat(wholeWidth);
  const empty = '-'.repeat(Math.max(0, emptyWidth));

  return `[${fillColor}${filled}${partChar}${N}${LIGHT_GRAY}${empty}${N}]`;
}

// ---------- Model-aware pricing (per million tokens) ----------
// input/output/cacheRead are flat. Cache WRITES depend on the cache entry's
// TTL: 5-minute (1.25x input) or 1-hour (2x input) — see cacheWrite5m/1h below.
// Verified against `ccusage` (community tool reading the same transcripts):
// Sonnet 5 bills at the same standard rate as Sonnet 4.6, not the documented
// intro discount — cross-checked exactly on real usage data, so the intro
// price is dropped here rather than trusted against a single doc source.
function sonnetRate() { return { input: 3.00, output: 15.00 }; }
const RATES = {
  opus:   { input: 5.00, output: 25.00 },
  sonnet: sonnetRate(),
  haiku:  { input: 1.00, output: 5.00 },
};

function getPricing(modelId) {
  const base = (() => {
    if (!modelId) return RATES.sonnet;
    const id = modelId.toLowerCase();
    if (/opus/.test(id)) return RATES.opus;
    if (/haiku/.test(id)) return RATES.haiku;
    return RATES.sonnet;
  })();
  return {
    input: base.input,
    output: base.output,
    cacheRead: base.input * 0.1,
    cacheWrite5m: base.input * 1.25,
    cacheWrite1h: base.input * 2,
  };
}

// ---------- Weekly / monthly cost (scans local transcript history) ----------
// Claude Code only exposes the CURRENT session's cost natively (data.cost.total_cost_usd).
// For rolling 7d/30d totals we sum token usage across every transcript under
// ~/.claude/projects/**/*.jsonl. Scanning that on every refresh (1s interval)
// is too slow, so results are cached to disk for CACHE_TTL_MS.
const USAGE_CACHE_FILE = path.join(os.tmpdir(), 'cc-statusline-usage-cache.json');
// No focus/refresh hook exists for statusline commands — Claude Code just
// re-runs this on its own refreshInterval. Shorter TTL = fresher numbers
// when you glance back at a stale terminal, at the cost of more frequent
// disk scans. Override with CC_SL_CACHE_TTL_MS if you want to tune it.
const CACHE_TTL_MS = configNumber('cacheTtlMs', 'CC_SL_CACHE_TTL_MS', 30 * 1000);

function costForUsage(usage, modelId) {
  if (!usage) return 0;
  // Historical transcripts can contain non-Claude entries (synthetic
  // follow-ups, third-party models routed through a proxy) — they aren't
  // billed at Claude per-token rates, so exclude rather than guess.
  if (!modelId || !/^claude-/i.test(modelId)) return 0;
  const p = getPricing(modelId);
  // cache_creation breaks down by TTL when present; older/partial records
  // may lack the breakdown — treat those as 5m (the API default TTL).
  const cc = usage.cache_creation || {};
  const cw1h = cc.ephemeral_1h_input_tokens || 0;
  const cw5m = cc.ephemeral_5m_input_tokens ||
    (cw1h === 0 ? (usage.cache_creation_input_tokens || 0) : 0);
  return (
    (usage.input_tokens || 0)            / 1e6 * p.input +
    (usage.output_tokens || 0)           / 1e6 * p.output +
    (usage.cache_read_input_tokens || 0) / 1e6 * p.cacheRead +
    cw5m / 1e6 * p.cacheWrite5m +
    cw1h / 1e6 * p.cacheWrite1h
  );
}

// Total tokens consumed by one usage record — input + output + cache read +
// cache write (same fields the cost math bills on).
function tokensForUsage(usage) {
  if (!usage) return 0;
  const cc = usage.cache_creation || {};
  const cw = ((cc.ephemeral_5m_input_tokens || 0) + (cc.ephemeral_1h_input_tokens || 0)) ||
    (usage.cache_creation_input_tokens || 0);
  return (usage.input_tokens || 0) + (usage.output_tokens || 0) +
    (usage.cache_read_input_tokens || 0) + cw;
}

function findTranscripts(dir) {
  let out = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out = out.concat(findTranscripts(full));
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full);
  }
  return out;
}

// Per-file usage cache — same incremental-append technique as
// getSessionTokens below. Most of the 300+ historical transcripts never
// change again once a session ends, so re-reading their full content on
// every aggregate cache miss (every CACHE_TTL_MS) was the actual hang:
// ~300MB read+parsed synchronously, blocking the statusline render. Caching
// an unchanged file costs one stat() instead of a full read+parse; only the
// live session's growing file pays for parsing (and only its new bytes).
//
// Cached as {cost, tokens} summed per CALENDAR DAY, not one record per
// message — a file can hold thousands of usage-bearing lines but only a
// handful of days, so this stays tiny regardless of transcript size. Cost:
// day-granularity means a week/month boundary falling mid-day is off by at
// most one day's cost — fine for a "~$" estimate. It also drops the
// cross-file message-id dedupe (compaction rewriting overlapping history
// into a new file) since buckets no longer carry ids — that was a rare,
// small overcount; day buckets trade it for a much smaller cache.
const DAY_MS = 86400000;

// Feature: "today" cost/token segment — buckets must align to LOCAL midnight,
// not UTC (UTC+7 here would reset "today" at 7am). Index = local calendar day.
function localDayIndex(ts) {
  return Math.floor((ts - new Date(ts).getTimezoneOffset() * 60000) / DAY_MS);
}

function fileUsageCachePath(file) {
  return path.join(os.tmpdir(), `cc-statusline-fileusage-${path.basename(file, '.jsonl')}.json`);
}

function getFileUsageDayBuckets(file, stat) {
  const cacheFile = fileUsageCachePath(file);
  let cache = null;
  try { cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch (_) {}
  // Guard against a cache written by an older/newer schema (e.g. mid-upgrade,
  // another concurrently-running statusline process on a different version)
  // — treat anything not shaped like {size, days: {}} as a miss, not a crash.
  // v2: day keys switched from UTC-day ms to localDayIndex — old caches
  // bucket on the wrong boundary, so rebuild them.
  if (cache && (cache.v !== 2 || typeof cache.days !== 'object' || cache.days === null)) cache = null;
  if (cache && cache.size === stat.size) return cache.days;

  let offset = 0;
  let days = {};
  let lastMsgId = '';
  if (cache && cache.size < stat.size) {
    offset = cache.size;
    days = cache.days;
    lastMsgId = cache.lastMsgId || '';
  }

  let chunk;
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(stat.size - offset);
    fs.readSync(fd, buf, 0, buf.length, offset);
    fs.closeSync(fd);
    chunk = buf.toString('utf8');
  } catch (_) { return days; }

  // Only parse up to the last newline — the tail may be a mid-write line.
  const lastNl = chunk.lastIndexOf('\n');
  if (lastNl === -1) return days;
  for (const line of chunk.slice(0, lastNl).split('\n')) {
    if (!line) continue;
    let entry;
    try { entry = JSON.parse(line); } catch (_) { continue; }
    const usage = entry.message?.usage;
    if (!usage) continue;
    // One assistant turn spans several lines sharing message.id, each
    // repeating the same usage — count it once (consecutive-only, same as
    // getSessionTokens).
    const msgId = entry.message?.id;
    if (msgId && msgId === lastMsgId) continue;
    if (msgId) lastMsgId = msgId;
    const ts = Date.parse(entry.timestamp);
    if (!Number.isFinite(ts)) continue;
    // Feature today-segment: bucket by local calendar day (v2 cache schema).
    const day = localDayIndex(ts);
    const bucket = days[day] || (days[day] = { cost: 0, tokens: 0 });
    bucket.cost += costForUsage(usage, entry.message?.model);
    bucket.tokens += tokensForUsage(usage);
  }

  try {
    fs.writeFileSync(cacheFile, JSON.stringify({
      v: 2, size: offset + lastNl + 1, days, lastMsgId,
    }));
  } catch (_) {}
  return days;
}

// Feature today-segment: also sum the current local day's bucket alongside
// the 7d/30d windows.
function scanUsageCost(sinceMonthMs, sinceWeekMs, nowMs) {
  const projectsDir = path.join(os.homedir(), '.claude', 'projects');
  let todayCost = 0;
  let weekCost = 0;
  let monthCost = 0;
  let todayTokens = 0;
  let weekTokens = 0;
  let monthTokens = 0;
  const sinceMonthDay = localDayIndex(sinceMonthMs);
  const sinceWeekDay = localDayIndex(sinceWeekMs);
  const todayDay = localDayIndex(nowMs);

  for (const file of findTranscripts(projectsDir)) {
    let stat;
    try { stat = fs.statSync(file); } catch (_) { continue; }
    // A transcript's mtime is its last write — if that's older than the
    // month window, every line in it is too, so skip the whole file.
    if (stat.mtimeMs < sinceMonthMs) continue;

    const days = getFileUsageDayBuckets(file, stat);
    for (const day in days) {
      const d = Number(day);
      if (d < sinceMonthDay) continue;
      const { cost, tokens } = days[day];
      monthCost += cost;
      monthTokens += tokens;
      if (d >= sinceWeekDay) { weekCost += cost; weekTokens += tokens; }
      if (d === todayDay) { todayCost += cost; todayTokens += tokens; }
    }
  }

  return { todayCost, weekCost, monthCost, todayTokens, weekTokens, monthTokens };
}

function getRollingCosts() {
  try {
    const cached = JSON.parse(fs.readFileSync(USAGE_CACHE_FILE, 'utf8'));
    // Reject caches written by older versions that lack the token totals
    // (todayTokens check also invalidates pre-today-segment caches).
    if (Date.now() - cached.computedAt < CACHE_TTL_MS &&
        typeof cached.todayTokens === 'number') return cached;
  } catch (_) {}

  const now = Date.now();
  const result = {
    ...scanUsageCost(now - 30 * 86400 * 1000, now - 7 * 86400 * 1000, now),
    computedAt: now,
  };
  try { fs.writeFileSync(USAGE_CACHE_FILE, JSON.stringify(result)); } catch (_) {}
  return result;
}

// ---------- Session token total (scans the session's own transcript) ----------
// No native cumulative token field exists in the stdin JSON
// (context_window.total_* is only the last turn's snapshot), so sum usage
// records from data.transcript_path. Incremental: cache the byte offset of
// the last fully-parsed line and only read what was appended since — the
// common per-refresh case parses nothing. A shrunk file (compaction rewrote
// history) triggers a full rescan from byte 0.
function sessionTokensCacheFile(transcriptPath) {
  return path.join(os.tmpdir(), `cc-statusline-session-tokens-${sessionHash(transcriptPath)}.json`);
}

function getSessionTokens(transcriptPath) {
  if (!transcriptPath) return null;
  let stat;
  try { stat = fs.statSync(transcriptPath); } catch (_) { return null; }

  const cacheFile = sessionTokensCacheFile(transcriptPath);
  let cache = null;
  try { cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch (_) {}
  if (cache?.path !== transcriptPath) cache = null;
  if (cache && cache.size === stat.size) return cache.tokens;

  let offset = 0;
  let tokens = 0;
  let lastMsgId = '';
  if (cache && cache.size < stat.size) {
    offset = cache.size;
    tokens = cache.tokens;
    lastMsgId = cache.lastMsgId || '';
  }

  let chunk;
  try {
    const fd = fs.openSync(transcriptPath, 'r');
    const buf = Buffer.alloc(stat.size - offset);
    fs.readSync(fd, buf, 0, buf.length, offset);
    fs.closeSync(fd);
    chunk = buf.toString('utf8');
  } catch (_) { return cache ? cache.tokens : null; }

  // Only parse up to the last newline — the tail may be a mid-write line.
  const lastNl = chunk.lastIndexOf('\n');
  if (lastNl === -1) return tokens;
  for (const line of chunk.slice(0, lastNl).split('\n')) {
    if (!line) continue;
    let entry;
    try { entry = JSON.parse(line); } catch (_) { continue; }
    const usage = entry.message?.usage;
    if (!usage) continue;
    // One assistant turn spans several lines sharing message.id, each
    // repeating the same usage — count it once. ponytail: consecutive-only
    // dedupe (a Set would need persisting); same-id lines are adjacent in
    // practice.
    const msgId = entry.message?.id;
    if (msgId && msgId === lastMsgId) continue;
    if (msgId) lastMsgId = msgId;
    tokens += tokensForUsage(usage);
  }

  try {
    fs.writeFileSync(cacheFile, JSON.stringify({
      path: transcriptPath, size: offset + lastNl + 1, tokens, lastMsgId,
    }));
  } catch (_) {}
  return tokens;
}

// ---------- Active subagent models ----------
// Subagent transcripts live in <dir>/<session_id>/subagents/agent-*.jsonl
// next to the main transcript. A fresh mtime means that agent is (very
// likely) still running; the last "model" occurrence in its tail says which
// model it runs on, the last "effort" its reasoning effort. ponytail: mtime
// freshness is a heuristic — there is no explicit running/finished signal in
// these files.
const AGENT_ACTIVE_MS = configNumber('agentActiveMs', 'CC_SL_AGENT_ACTIVE_MS', 60 * 1000);

// Last `"key":"value"` string value in a JSONL tail, or undefined.
function lastJsonString(text, key) {
  const marker = `"${key}":"`;
  const idx = text.lastIndexOf(marker);
  if (idx === -1) return undefined;
  const end = text.indexOf('"', idx + marker.length);
  return end > idx ? text.slice(idx + marker.length, end) : undefined;
}

// Feature: returns [{ model, effort }] per distinct running model+effort pair.
function getActiveAgentModels(transcriptPath) {
  if (!transcriptPath) return [];
  const dir = path.join(path.dirname(transcriptPath),
    path.basename(transcriptPath, '.jsonl'), 'subagents');
  let names;
  try { names = fs.readdirSync(dir); } catch (_) { return []; }
  const agents = new Map();
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    const full = path.join(dir, name);
    let stat;
    try { stat = fs.statSync(full); } catch (_) { continue; }
    if (Date.now() - stat.mtimeMs > AGENT_ACTIVE_MS) continue;
    // Tail read only — the last assistant line is what carries model + effort.
    let tail = '';
    try {
      const fd = fs.openSync(full, 'r');
      const start = Math.max(0, stat.size - 8192);
      const buf = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      fs.closeSync(fd);
      tail = buf.toString('utf8');
    } catch (_) { continue; }
    const model = lastJsonString(tail, 'model');
    if (!model) continue;
    const effort = lastJsonString(tail, 'effort');
    agents.set(`${model}|${effort ?? ''}`, { model, effort });
  }
  return [...agents.values()];
}

// ---------- Running Codex review ----------
// Feature: true while a `codex-companion.mjs review|adversarial-review` process
// (spawned by hooks/codex-review.sh) descends from this session's claude pid.
// ponytail: one `ps` per render; filter by mode if other companion modes matter.
const CODEX_REVIEW_RE = /codex-companion\.mjs\s+(review|adversarial-review)\b/;

function isCodexReviewing(sessionId) {
  const s = findLiveSession(sessionId);
  if (!s) return false;
  let out;
  try {
    out = execSync('ps -axo pid=,ppid=,command=',
      { encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (_) { return false; }
  const parentOf = new Map();
  const reviews = [];
  for (const line of out.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    parentOf.set(m[1], m[2]);
    if (CODEX_REVIEW_RE.test(m[3])) reviews.push(m[1]);
  }
  const claudePid = String(s.pid);
  return reviews.some((pid) => {
    for (let p = parentOf.get(pid); p && p !== '1'; p = parentOf.get(p)) {
      if (p === claudePid) return true;
    }
    return false;
  });
}

// ---------- Ultracode detection (shimmer trigger) ----------
// Real session flag: the "ultracode" boolean settings key (toggled via /config
// or --settings), not a prompt-keyword guess — merely mentioning the word in a
// prompt must not light the shimmer. ponytail: per-session --settings /
// apply_flag_settings overrides never touch these files, so that path isn't
// detected; settings.json + settings.local.json cover the /config toggle.
function isUltracode() {
  for (const name of ['settings.local.json', 'settings.json']) {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', name), 'utf8'));
      if (typeof s.ultracode === 'boolean') return s.ultracode;
    } catch (_) {}
  }
  return false;
}

// ---------- Remote control detection ----------
// Feature: 🔗 indicator when this session is under Remote Control
// (claude.ai/mobile). No statusline JSON field exists for it (v2.1.202);
// the signal lives in ~/.claude/sessions/<pid>.json as a non-null
// bridgeSessionId. Match by sessionId; skip files whose pid is dead —
// stale files from ended sessions can carry the same sessionId (resume).
// DRY: this session's live entry in ~/.claude/sessions/<pid>.json (shared by the
// Remote Control indicator and the net-usage segment), or null.
function findLiveSession(sessionId) {
  if (!sessionId) return null;
  const dir = path.join(os.homedir(), '.claude', 'sessions');
  let names;
  try { names = fs.readdirSync(dir); } catch (_) { return null; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    let s;
    try { s = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch (_) { continue; }
    if (s.sessionId !== sessionId) continue;
    try { process.kill(s.pid, 0); } catch (_) { continue; }
    return s;
  }
  return null;
}

function isRemoteControlled(sessionId) {
  return !!findLiveSession(sessionId)?.bridgeSessionId;
}

// Feature net-usage: bytes up/down of this session's `claude` process (macOS `nettop`,
// ~20ms), saved per session to ~/.claude/state/net-usage/<sid>.json for later stats.
// ponytail: only the claude process itself — child processes (git/yarn/MCP servers) not counted.
function getNetUsage(sessionId) {
  const s = findLiveSession(sessionId);
  if (!s) return null;
  let out;
  try {
    out = execSync(`nettop -P -L 1 -x -n -J bytes_in,bytes_out -p ${Number(s.pid)}`,
      { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (_) { return null; }
  // Output: header line, then "<name>.<pid>,<bytes_in>,<bytes_out>,"
  const [, inB, outB] = (out.split('\n')[1] || '').split(',');
  const bytesIn = Number(inB), bytesOut = Number(outB);
  if (!inB || !outB || !Number.isFinite(bytesIn) || !Number.isFinite(bytesOut)) return null;
  try {
    const file = path.join(os.homedir(), '.claude', 'state', 'net-usage', `${sessionId}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      sessionId, pid: s.pid, cwd: data.workspace?.current_dir || data.cwd || '',
      bytesIn, bytesOut, updatedAt: Math.floor(Date.now() / 1000),
    }));
  } catch (_) {}
  return { bytesIn, bytesOut };
}

function fmtBytes(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(1) + 'GB';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'MB';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'KB';
  return `${n}B`;
}

// ---------- Helpers ----------
// Feature: per-tier model color — cheapest→priciest, keyed off model id then
// display name; falls back to the warm-orange B when nothing matches.
const MODEL_TIER_RGB = [
  [/fable|mythos/i, [190, 120, 255]], // top tier / priciest — purple
  [/opus/i,   [240, 140, 60]],        // orange
  [/sonnet/i, [80, 170, 255]],        // blue
  [/haiku/i,  [90, 200, 120]],        // cheapest — green
];
function modelTierRgb(id, display) {
  const hay = `${id || ''} ${display || ''}`;
  for (const [re, c] of MODEL_TIER_RGB) if (re.test(hay)) return rgb(c);
  return B;
}

// Feature: effort-level color scale (same cheap→expensive idea as model tiers);
// unknown level → dim D.
const EFFORT_RGB = { low: [90, 200, 120], medium: [80, 170, 255], high: [240, 140, 60], xhigh: [235, 80, 80], max: [190, 120, 255] };
function effortRgb(level) {
  const c = EFFORT_RGB[level];
  return c ? rgb(c) : D;
}

// Feature: ultracode shimmer — HSL(h,1,0.65)→RGB for the per-char rainbow.
function hslToRgb(h, s, l) {
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  return [Math.round(f(0) * 255), Math.round(f(8) * 255), Math.round(f(4) * 255)];
}
// The refreshInterval re-renders this each tick, so the Date.now() phase
// advancing per render IS the animation; only ever runs in the ultracode branch.
function shimmer(text) {
  const t = Date.now();
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const hue = (t / 50 + i * 20) % 360;
    out += rgb(hslToRgb(hue, 1.0, 0.65)) + text[i];
  }
  return out + N;
}

// Family name ("Opus", "Sonnet", …) of a model id, or undefined if unknown.
function modelFamily(id) {
  if (/opus/i.test(id)) return 'Opus';
  if (/sonnet/i.test(id)) return 'Sonnet';
  if (/haiku/i.test(id)) return 'Haiku';
  if (/fable/i.test(id)) return 'Fable';
  return undefined;
}

function formatModel(id, display) {
  if (!id) return display || '';
  const name = modelFamily(id);
  if (!name) return display || id.slice(0, 20);
  const is1M = /1m/i.test(id) || /1m/i.test(display || '');
  const m = id.match(/(opus|sonnet|haiku|fable)-(\d+)-(\d+)/i);
  const version = m ? `${m[2]}.${m[3]}` : null;
  const suffix = is1M ? ' 1M' : '';
  if (version) return `${name} ${version}${suffix}`;
  return (display || name) + suffix;
}

function timeUntil(ts) {
  if (!ts || ts === 'null' || ts === '0' || ts === 0) return '';
  const now = Math.floor(Date.now() / 1000);
  const diff = Number(ts) - now;
  if (diff <= 0) return 'now';
  const days = (diff / 86400) | 0;
  const hours = ((diff % 86400) / 3600) | 0;
  const mins = ((diff % 3600) / 60) | 0;
  if (days > 0) return `${days}d${hours}h`;
  if (hours > 0) return `${hours}h${mins}m`;
  return `${mins}m`;
}

// ---------- Gitmoji branch-prefix mapping ----------
// https://gist.github.com/parmentf/035de27d6ed1dce0b36a
const BRANCH_EMOJI = {
  feat: '✨', feature: '✨',
  fix: '🐛', bugfix: '🐛',
  hotfix: '🚑️',
  release: '🔖',
  deploy: '🚀',
  chore: '🔧',
  docs: '📝', doc: '📝',
  refactor: '♻️',
  test: '🧪', tests: '🧪',
  perf: '⚡️',
  style: '💄',
  build: '📦️',
  ci: '👷',
  revert: '⏪️',
  wip: '🚧',
  security: '🔒️',
};

function branchEmoji(branchName) {
  const prefix = branchName.split(/[\/-]/)[0].toLowerCase();
  return BRANCH_EMOJI[prefix] || '';
}
const DEFAULT_BRANCH_ICON = '';

// ---------- JokeAPI (https://v2.jokeapi.dev) — batched, cached, never blocking ----------
// The render path is invoked every refreshInterval (as low as 1s), so it
// NEVER makes a network call itself — that would hammer JokeAPI and risk
// getting the caller's (hashed) IP rate-limited/blacklisted per their policy.
// Instead: read whatever's cached; if the cache is stale, fire a detached
// background process to refresh it (fetches a batch of 10 in one request)
// and move on immediately. Falls back to the local joke list in
// statusline-funny.sh whenever the cache is empty or the API is unreachable.
const JOKE_CACHE_FILE = path.join(os.tmpdir(), 'cc-statusline-jokeapi-cache.json');
const JOKE_REFRESH_LOCK_FILE = path.join(os.tmpdir(), 'cc-statusline-jokeapi-refresh.lock');
const JOKE_CACHE_TTL_MS = configNumber('jokeTtlMs', 'CC_SL_JOKE_TTL_MS', 15 * 60 * 1000); // 15 min
const JOKE_API_URL = 'https://v2.jokeapi.dev/joke/Programming?type=single,twopart' +
  '&blacklistFlags=nsfw,racist,sexist,religious,political,explicit&amount=10';

function readJokeCache() {
  try { return JSON.parse(fs.readFileSync(JOKE_CACHE_FILE, 'utf8')); } catch (_) { return null; }
}

function maybeRefreshJokeCacheInBackground() {
  const cache = readJokeCache();
  if (cache && Date.now() - cache.fetchedAt < JOKE_CACHE_TTL_MS) return; // still fresh
  // Debounce: many statusline invocations can pile up while stale (1s
  // refreshInterval) — only let one background fetch run at a time.
  try {
    const lock = fs.statSync(JOKE_REFRESH_LOCK_FILE);
    if (Date.now() - lock.mtimeMs < 60 * 1000) return; // a fetch is already in flight
  } catch (_) {}
  try { fs.writeFileSync(JOKE_REFRESH_LOCK_FILE, ''); } catch (_) { return; }

  const fetchScript = `
    fetch(${JSON.stringify(JOKE_API_URL)}, { signal: AbortSignal.timeout(5000) })
      .then(r => r.json())
      .then(data => {
        if (!data || data.error || !Array.isArray(data.jokes)) return;
        const jokes = data.jokes
          .map(j => j.type === 'single' ? j.joke : \`\${j.setup} — \${j.delivery}\`)
          .filter(Boolean)
          .filter(j => !/[\\r\\n]/.test(j));
        if (jokes.length) {
          require('fs').writeFileSync(${JSON.stringify(JOKE_CACHE_FILE)},
            JSON.stringify({ jokes, fetchedAt: Date.now() }));
        }
      })
      .catch(() => {})
      .finally(() => { try { require('fs').unlinkSync(${JSON.stringify(JOKE_REFRESH_LOCK_FILE)}); } catch (_) {} });
  `;
  try {
    const child = spawn(process.execPath, ['-e', fetchScript], { detached: true, stdio: 'ignore' });
    child.unref();
  } catch (_) {}
}

const JOKE_ROTATE_MS = configNumber('jokeRotateMs', 'CC_SL_JOKE_ROTATE_MS', 30 * 1000);

function sessionHash(sessionId) {
  let hash = 0;
  for (const ch of String(sessionId || '')) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return hash;
}

// A single slot number, ticking every JOKE_ROTATE_MS and offset per session
// so concurrent windows land on different jokes. Reused for both picking an
// item from a list AND alternating which source (local vs JokeAPI) to show.
function rotationSlot(sessionId) {
  return Math.floor(Date.now() / JOKE_ROTATE_MS) + sessionHash(sessionId);
}

// Mix the slot number so consecutive rotations land on unrelated list
// indices (genuinely random-looking) instead of just walking the list in
// order — still deterministic per slot, so it stays stable within one
// JOKE_ROTATE_MS window.
function mixHash(n) {
  n = Number(n) >>> 0;
  n ^= n >>> 16; n = Math.imul(n, 0x45d9f3b);
  n ^= n >>> 16; n = Math.imul(n, 0x45d9f3b);
  n ^= n >>> 16;
  return n >>> 0;
}

function pickFromList(list, slot) {
  if (!list.length) return '';
  return list[mixHash(slot) % list.length];
}

function fmt1(n) {
  const v = Number(n) || 0;
  const rounded = Math.round(v * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : v.toFixed(1);
}

function fmtTok(n) {
  n = Number(n) || 0;
  if (n >= 1e9) return (n / 1e9).toFixed(1) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(n);
}

function fmtCost(c) {
  c = Number(c) || 0;
  if (c >= 1.0) return c.toFixed(2);
  if (c >= 0.01) return c.toFixed(3);
  return c.toFixed(4);
}

// ---------- Extract metrics ----------
const cwd = data.workspace?.current_dir || data.cwd || process.cwd();
const home = process.env.HOME || os.homedir();
const shortPath = cwd.startsWith(home) ? '~' + cwd.slice(home.length) : cwd;

let branch = '';
try {
  branch = execSync(`git -C "${cwd}" symbolic-ref --short HEAD 2>/dev/null`,
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
} catch (_) {}

// Linked-worktree name — basename of the per-worktree git dir
// (<main>/.git/worktrees/<name>). Empty in the main checkout, where
// git-dir === git-common-dir and the folder path already says it all.
function getWorktreeName() {
  try {
    const [gitDir, commonDir] = execSync(`git -C "${cwd}" rev-parse --path-format=absolute --git-dir --git-common-dir 2>/dev/null`,
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n');
    if (gitDir && commonDir && gitDir !== commonDir) return path.basename(gitDir);
  } catch (_) {}
  return '';
}

const modelId = data.model?.id || (typeof data.model === 'string' ? data.model : '');
const modelDisplay = data.model?.display_name || '';

const ctxPct = parseFloat(data.context_window?.used_percentage ?? 0);

// Prefer Claude Code's own cumulative cost (data.cost.total_cost_usd) — it
// sums every turn across the whole session. context_window.current_usage is
// only the last turn's usage snapshot, not a running total, and undercounts
// badly once turns/compactions pile up. Fall back to it only when the
// native field is absent, reusing the same TTL-aware cost math as the
// historical scan below.
const nativeCost = parseFloat(data.cost?.total_cost_usd);
const sessionCost = Number.isFinite(nativeCost)
  ? nativeCost
  : costForUsage(data.context_window?.current_usage, modelId || 'claude-sonnet-5');

const fiveHrPct = data.rate_limits?.five_hour?.used_percentage;
const fiveHrReset = data.rate_limits?.five_hour?.resets_at;
const weeklyPct = data.rate_limits?.seven_day?.used_percentage;
const weeklyReset = data.rate_limits?.seven_day?.resets_at;

// Feature usage-limit-gate: snapshot rate limits for cc-rule's
// usage-limit-gate.sh (hooks don't receive rate_limits). Atomic tmp+rename;
// never breaks rendering.
if (data.rate_limits) {
  try {
    const win = (w) => ({ used_percentage: w?.used_percentage ?? null, resets_at: w?.resets_at ?? null });
    const json = JSON.stringify({
      five_hour: win(data.rate_limits.five_hour),
      seven_day: win(data.rate_limits.seven_day),
      updated_at: Math.floor(Date.now() / 1000),
    });
    const stateDir = path.join(os.homedir(), '.claude', 'state');
    const writeAtomic = (file) => {
      const tmp = `${file}.${process.pid}.tmp`;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, json);
      fs.renameSync(tmp, file);
    };
    // Per-session copy: the gate reads its own session's file, since sessions on different accounts
    // overwrite the shared one (last writer wins → old account's usage after a switch).
    if (/^[A-Za-z0-9_-]+$/.test(data.session_id || '')) {
      writeAtomic(path.join(stateDir, 'rate-limits', `${data.session_id}.json`));
    }
    // compat: shared snapshot kept for readers outside cc-rule's per-session gate
    writeAtomic(path.join(stateDir, 'rate-limits.json'));
  } catch (_) {}
}

// ---------- Feature toggles ----------
const SHOW_FOLDER = enabled('folder', 'CC_SL_FOLDER');
const SHOW_GIT = enabled('git', 'CC_SL_GIT');
const SHOW_WORKTREE = enabled('worktree', 'CC_SL_WORKTREE');
const SHOW_FUNNY = enabled('funny', 'CC_SL_FUNNY');
const SHOW_MODEL = enabled('model', 'CC_SL_MODEL');
// Feature: effort-level word shown right after the model name.
const SHOW_EFFORT = enabled('effort', 'CC_SL_EFFORT');
const SHOW_CONTEXT = enabled('context', 'CC_SL_CONTEXT');
// Feature: session network usage (🌐 ↑out ↓in) right after context on the usage row.
const SHOW_NET = enabled('net', 'CC_SL_NET');
// Feature: per-turn cost/tokens (current or just-finished prompt) next to context.
const SHOW_TURN = enabled('turn', 'CC_SL_TURN');
const SHOW_SESSION = enabled('session', 'CC_SL_SESSION');
const SHOW_ROLLING = enabled('rolling', 'CC_SL_ROLLING');
const SHOW_RATELIMITS = enabled('ratelimits', 'CC_SL_RATELIMITS');
// Token counts shown next to the session / 7d / 30d cost figures.
const SHOW_TOKENS = enabled('tokens', 'CC_SL_TOKENS');
// Feature: 🔗 remote-control indicator — shown only when active.
const SHOW_REMOTE = enabled('remote', 'CC_SL_REMOTE');
// Feature: today's cost/tokens next to session / 7d / 30d.
const SHOW_TODAY = enabled('today', 'CC_SL_TODAY');
// Feature: progress bars on context + rate-limit segments; off = % only.
const SHOW_BARS = enabled('bars', 'CC_SL_BARS');
// Separate from SHOW_FUNNY: this one gates the network call specifically —
// off means "local jokes only", never touching JokeAPI at all.
const SHOW_JOKEAPI = enabled('jokeapi', 'CC_SL_JOKEAPI');
const SHOW_MR = enabled('mr', 'CC_SL_MR');

// ---------- Build lines ----------
const lines = [];

let funny = '';
if (SHOW_FUNNY) {
  const sessionId = data.session_id || '';
  const slot = rotationSlot(sessionId);
  let apiText = '';
  if (SHOW_JOKEAPI) {
    maybeRefreshJokeCacheInBackground();
    const cache = readJokeCache();
    if (cache?.jokes?.length) apiText = pickFromList(cache.jokes, slot);
  }
  // Alternate source every JOKE_ROTATE_MS: even slot -> local list, odd
  // slot -> JokeAPI (falls back to local if the API cache isn't ready yet).
  let jokeText = '';
  if (slot % 2 === 1 && apiText) {
    jokeText = apiText;
  } else {
    try {
      jokeText = execSync(`bash "${path.join(__dirname, 'statusline-funny.sh')}" "${sessionId}" "${Math.round(JOKE_ROTATE_MS / 1000)}"`,
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trimEnd();
    } catch (_) {}
    if (!jokeText) jokeText = apiText;
  }
  if (jokeText) {
    // No collapsing or truncation — long jokes (and JokeAPI's embedded
    // newlines) just wrap onto extra terminal lines naturally.
    funny = `\x1b[3m\x1b[38;2;230;120;80m💬 ${jokeText}${N}`;
  }
}

// Line 1: git branch + model/effort + cwd + per-turn cost — context lives on the usage row below.
let line1 = '';
// Feature remote-indicator: always first, before the 📁 cwd — 🔗 ✅ while
// Remote Control is active, 🔗 ❌ while not.
if (SHOW_REMOTE) {
  const rc = isRemoteControlled(data.session_id);
  line1 += `🔗 ${rc ? '✅' : '❌'}`;
}
// UI: | separators between branch / folder / worktree, matching other segments; branch leads.
if (SHOW_GIT && branch) {
  const icon = branchEmoji(branch) || DEFAULT_BRANCH_ICON;
  if (line1) line1 += ` ${D}|${N} `;
  line1 += `${SL_GIT}${icon} ${branch}${N}`;
}
// UI: folder + worktree go after the model/effort block (row order: 🔗 | branch | ◆ model ⚙ effort | 📁 | ⧉).
let line1Tail = '';
if (SHOW_FOLDER) {
  line1Tail += `${SL_YELLOW}📁 ${shortPath}${N}`;
}
if (SHOW_WORKTREE) {
  const worktree = getWorktreeName();
  if (worktree) {
    if (line1Tail) line1Tail += ` ${D}|${N} `;
    line1Tail += `${C}⧉ ${worktree}${N}`;
  }
}

let line2 = '';
if (SHOW_MODEL && modelId) {
  const ms = modelDisplay || formatModel(modelId, modelDisplay);
  // Feature: effort word after the model name; toggle-gated, absent level omits it.
  const effortLevel = SHOW_EFFORT ? data.effort?.level : undefined;
  if (isUltracode()) {
    // Feature: ultracode shimmer — rainbow-animate the whole model+effort text.
    line2 = shimmer(`◆ ${ms}${effortLevel ? ` ⚙ ${effortLevel}` : ''}`);
  } else {
    // Feature: per-tier model color (falls back to B), effort gets a dim icon.
    line2 = `${modelTierRgb(modelId, modelDisplay)}◆ ${ms}${N}`;
    if (effortLevel) line2 += ` ${D}⚙${N} ${effortRgb(effortLevel)}${effortLevel}${N}`;
  }
  // Append models of currently-running subagents, each colored by its own tier
  // (the ⤷ arrow, brackets and separators stay dim; the arrow alone separates),
  // e.g. "◆ Fable 5 ⚙ high ⤷ [Opus-high]";
  // family name only (no version) keeps the bracket short; the effort suffix
  // follows the same `effort` toggle as the main model's.
  const agentModels = getActiveAgentModels(data.transcript_path)
    .map(({ model, effort }) => `${D}[${N}${modelTierRgb(model, '')}${modelFamily(model) ?? formatModel(model, '')}${N}`
      + (SHOW_EFFORT && effort ? `${D}-${N}${effortRgb(effort)}${effort}${N}` : '')
      + `${D}]${N}`);
  // Feature: a running Codex review joins the same list as a plain "[Codex]".
  if (isCodexReviewing(data.session_id)) agentModels.push(`${D}[${N}${modelTierRgb('codex', '')}Codex${N}${D}]${N}`);
  if (agentModels.length) line2 += ` ${D}⤷${N} ${agentModels.join(' ')}`;
}

let turnSeg = '';
// Feature: per-turn cost/tokens — growth since the current prompt's baseline.
// Resets on a new prompt_id; queued mid-turn messages keep the same id, so
// they don't reset it. Rendered at the end of the first row. ponytail: tokens
// are main-loop only (getSessionTokens doesn't sum subagent transcripts),
// while totalCost is the native session total incl. subagents.
if (SHOW_TURN && data.prompt_id) {
  const totalCost = sessionCost; // reuse the native cumulative cost, don't re-read
  const totalTokens = getSessionTokens(data.transcript_path);
  const turnStateFile = path.join(os.tmpdir(), 'cc-statusline-turn-' + sessionHash(data.session_id) + '.json');
  let ts = null;
  try { ts = JSON.parse(fs.readFileSync(turnStateFile, 'utf8')); } catch (_) {}

  let baseCost, baseTokens;
  if (!ts || ts.promptId !== data.prompt_id) {
    // New prompt (or first run): seed from the last sample taken before it appeared.
    baseCost = ts ? ts.prevCost : totalCost;
    baseTokens = ts ? ts.prevTokens : totalTokens;
  } else {
    baseCost = ts.baseCost;
    baseTokens = ts.baseTokens;
  }
  // Clamp: a session restart/compaction can shrink totals below the baseline.
  if (baseCost > totalCost) baseCost = totalCost;
  if (totalTokens != null && baseTokens != null && baseTokens > totalTokens) baseTokens = totalTokens;

  try {
    fs.writeFileSync(turnStateFile, JSON.stringify({
      promptId: data.prompt_id, baseCost, baseTokens, prevCost: totalCost, prevTokens: totalTokens,
    }));
  } catch (_) {}

  turnSeg = `${D}⚡${N} ${C}~$${fmtCost(totalCost - baseCost)}${N}`;
  if (SHOW_TOKENS && totalTokens != null && baseTokens != null) {
    turnSeg += ` ${D}🪙 ${fmtTok(totalTokens - baseTokens)}${N}`;
  }
}
// Feature: per-turn segment appended to the end of the first row.
let row1 = [line1, line2.trimStart(), line1Tail].filter(Boolean).join(` ${D}|${N} `);
if (turnSeg) row1 = row1 ? `${row1} ${D}|${N} ${turnSeg}` : turnSeg;
if (row1) lines.push(row1);

// Line 2: all usage together — context bar, then session /
// today / 7d / 30d costs, with the rate-limit bars (5h/7d) last.
let line3 = '';
if (SHOW_CONTEXT) {
  const ctxColor = pctColor(ctxPct);
  // Feature bars-toggle: /sl bars off drops the bar, keeps the %.
  const ctxBar = SHOW_BARS ? `${progressBar(ctxPct)} ` : '';
  if (line3) line3 += ` ${D}|${N} `;
  line3 += `${D}🧠${N} ${ctxBar}${ctxColor}${fmt1(ctxPct)}%${N}`;
}
if (SHOW_NET) {
  const net = getNetUsage(data.session_id);
  if (net) {
    if (line3) line3 += ` ${D}|${N} `;
    line3 += `${D}🌐 ↑${N}${C}${fmtBytes(net.bytesOut)}${N} ${D}↓${N}${C}${fmtBytes(net.bytesIn)}${N}`;
  }
}
if (SHOW_SESSION) {
  // Fix: separator after context now that the turn segment moved to row 1.
  if (line3) line3 += ` ${D}|${N} `;
  line3 += `${D}💰${N} ${C}~$${fmtCost(sessionCost)}${N}`;
  if (SHOW_TOKENS) {
    const sessionTokens = getSessionTokens(data.transcript_path);
    if (sessionTokens != null) line3 += ` ${D}🪙 ${fmtTok(sessionTokens)}${N}`;
  }
}
// Feature today-segment: today's cost/tokens shown between session and 7d/30d.
if (SHOW_TODAY || SHOW_ROLLING) {
  const { todayCost, weekCost, monthCost, todayTokens, weekTokens, monthTokens } = getRollingCosts();
  const seg = (label, cost, tokens) => {
    const tok = SHOW_TOKENS ? ` ${D}🪙 ${fmtTok(tokens)}${N}` : '';
    return `${D}${label} 💰${N} ${C}~$${fmtCost(cost)}${N}${tok}`;
  };
  const segs = [];
  if (SHOW_TODAY) segs.push(seg('today', todayCost, todayTokens));
  if (SHOW_ROLLING) segs.push(seg('7d', weekCost, weekTokens), seg('30d', monthCost, monthTokens));
  if (line3) line3 += ` ${D}|${N} `;
  line3 += segs.join(` ${D}|${N} `);
}
if (SHOW_RATELIMITS) {
  // Feature bars-toggle: /sl bars off drops the bars, keeps the %.
  if (fiveHrPct != null && fiveHrPct !== '') {
    const p = parseFloat(fiveHrPct);
    if (line3) line3 += ` ${D}|${N} `;
    line3 += `${D}5h:${N} ${SHOW_BARS ? progressBar(p) + ' ' : ''}${pctColor(p)}${fmt1(p)}%${N}`;
    const r = timeUntil(fiveHrReset);
    if (r) line3 += ` ${D}⏱${N} ${r}`;
  }
  if (weeklyPct != null && weeklyPct !== '') {
    const p = parseFloat(weeklyPct);
    if (line3) line3 += ` ${D}|${N} `;
    line3 += `${D}7d:${N} ${SHOW_BARS ? progressBar(p) + ' ' : ''}${pctColor(p)}${fmt1(p)}%${N}`;
    const r = timeUntil(weeklyReset);
    if (r) line3 += ` ${D}⏱${N} ${r}`;
  }
}
if (line3) lines.push(line3.trimStart());

// Pending MR links pinned from the cc-rule mr-link.sh state file (TSV: repo, source, target, [text](url));
// clickable via OSC 8, so the chat never has to resend them. The hook drops merged entries.
if (SHOW_MR && /^[A-Za-z0-9_-]+$/.test(data.session_id || '')) {
  let mrRows = [];
  try {
    mrRows = fs.readFileSync(path.join(os.homedir(), '.claude', 'hooks', 'state', 'mr-link', data.session_id), 'utf8')
      .split('\n').filter(Boolean).map((row) => row.split('\t'))
      .reverse(); // save appends, so newest MR shows leftmost

  } catch (_) {}
  // Label = "<target> (BE|FE)" from the repo name; same target + side twice → repo name tells them apart.
  // ponytail: name heuristic; repos named neither way fall back to FE.
  const mrSide = (repo) => (/(^|[-_])(api|server|backend|be|service)([-_]|$)/i.test(repo) ? 'BE' : 'FE');
  const mrItems = mrRows.map(([repo = '', , target, md = '']) => ({
    url: (md.match(/\]\((.+)\)$/) || [])[1],
    name: path.basename(repo).replace(/-\d+$/, ''),
    target,
  })).filter((m) => m.url).map((m) => ({ ...m, key: `${m.target} (${mrSide(m.name)})` }));
  const mrKeyCount = mrItems.reduce((acc, m) => acc.set(m.key, (acc.get(m.key) || 0) + 1), new Map());
  const mrLinks = mrItems.map((m) => {
    const label = mrKeyCount.get(m.key) > 1 ? `${m.target} (${m.name})` : m.key;
    return `\x1b]8;;${m.url}\x1b\\${C}${label}${N}\x1b]8;;\x1b\\`;
  });
  if (mrLinks.length) lines.push(`${D}🔀 MR:${N} ${mrLinks.join(` ${D}|${N} `)}`);
}

// Last line: the joke — on its own row so long ones wrap freely without
// pushing the data lines around.
if (funny) lines.push(funny);

process.stdout.write(lines.join('\n'));
