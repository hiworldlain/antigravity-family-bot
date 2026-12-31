// Counts your Antigravity use, so the family bot can show your own share, and
// pauses Antigravity when your share is used up.
//
// It reads the model name, timestamp and token numbers from Antigravity's local
// conversation databases (gen_metadata) with transcript_full.jsonl fallback. It
// sends only those numbers and a random computer ID, OS, version and health
// state. What you write never leaves your computer.
//
// Every 2 minutes on your own relay (every 5 minutes on ntfy.sh) it scans locally for
// missed turns (sending nothing when idle) and once an hour checks for signed updates
// approved by the plan owner.
//
// The family bot sends you this file with the one line that sets it up. To take
// it off again, run ~/.family-counter/run remove (or run.cmd remove on Windows).

const CONFIG = {}; // The family bot fills this in for each person.
const RELAY = null; // Filled in before signing when the family runs its own relay.

const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const zlib = require('zlib');
const { spawn, spawnSync } = require('child_process');

const DIR = path.join(os.homedir(), '.family-counter');
const file = (name) => path.join(DIR, name);
const COUNTER = file('family-counter.js');
const GEMINI = path.join(os.homedir(), '.gemini');
const HOOKS = path.join(GEMINI, 'config', 'hooks.json');
const TASK = 'family-counter'; // The background check, in the computer's own list of tasks.
const PLIST = path.join(os.homedir(), 'Library', 'LaunchAgents', TASK + '.plist');
const EVENTS = ['PreInvocation', 'PostInvocation', 'Stop'];
const relayBase = RELAY && typeof RELAY.base === 'string' ? RELAY.base.replace(/\/+$/, '') : '';
const relayToken = RELAY && typeof RELAY.token === 'string' ? RELAY.token : '';
const OWN_RELAY = Boolean(relayBase && relayToken);
const BATCH_MS = Number(process.env.FAMILY_COUNTER_BATCH_MS || 90000);
const FLUSH_MS = Number(process.env.FAMILY_COUNTER_FLUSH_MS || (process.env.FAMILY_COUNTER_BATCH_MS ? BATCH_MS : 15000));
const OWN_BATCH_MS = 15000; // Own relay batches for 15s instead of 90s; ntfy.sh keeps BATCH_MS.
const OWN_FLUSH_MS = 3000; // Own relay flushes 3s after Stop/check.
const SLOW_MS = 600000; // Public ntfy.sh takes 250 messages a day from one home; our own relay caps at 5000/day.
const CHECK_MS = 300000; // Public ntfy.sh background check runs every 5 minutes (own relay uses 2 minutes).
const OWN_CHECK_MS = 120000;
const IDLE_MS = Number(process.env.FAMILY_COUNTER_IDLE_MS || 120000); // A chat that is at work may still be counted by hooks.
const OWN_ACTIVE_GRACE_MS = 20000;
const ACTIVE_GRACE_MS = Number(process.env.FAMILY_COUNTER_ACTIVE_GRACE_MS ?? (process.env.FAMILY_COUNTER_IDLE_MS === '0' ? 0 : 60000));
const ENOUGH = 3; // Requests of a chat without a count before that is called a problem. One can be a canceled request.
const ROWS = 40; // ntfy.sh / legacy 4KB relay row cap; own relay uses OWN_ROWS / OWN_MAX_BYTES with 413 fallback.
const OWN_ROWS = 200;
const OWN_MAX_BYTES = 28000;
const PAUSE_REFRESH_MS = process.env.FAMILY_COUNTER_BATCH_MS ? 0 : 60000;
const MAX_QUEUE_AGE_MS = 7 * 86400000;
const MIN_VALID_TS = Date.UTC(2025, 0, 1);

const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };
const load = (name) => parse(read(file(name))) || {};
const changed = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
const list = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } };
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const touch = (name) => { try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(file(name), ''); } catch {} };
const detach = (cmd, args, opts) => {
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true, ...opts });
    child.on('error', () => {});
    child.unref();
  } catch {}
};
const background = (task) => detach(process.execPath, [__filename, task]);
const SYSTEM = { darwin: 'Mac', win32: 'Windows' }[process.platform] || 'Linux';
const THIRD_PARTY = /(?:^|[^a-z0-9])(claude|gpt|openai|anthropic|sonnet|opus|haiku|o[1-9]|oss|deepseek|qwen|kimi|moonshot|grok|xai|llama|meta|mistral|codestral|glm|minimax)(?:$|[^a-z0-9])/i;
const GEMINI_MODEL = /(?:^|[^a-z0-9])(gemini|gemma|google|neon|carbon|hydrogen|helium|argon|krypton|xenon|radon|oganesson|lithium|beryllium|boron|nitrogen|oxygen|fluorine|sodium|magnesium|silicon|phosphorus|sulfur|chlorine|orchestrator|genie|antigravity|learnlm|auto|pro|flash|flash[-_ ]?lite|ultra|nano)(?:$|[^a-z0-9])/i;
const GENERIC_MODEL = /^(auto|default|unknown|orchestrator|gemini)$/i;
const kind = (model) => (THIRD_PARTY.test(String(model || '')) ? 'other' : GEMINI_MODEL.test(String(model || '')) ? 'gemini' : 'other');

// ------------------------------------------------------------ In Antigravity

// Antigravity describes the request on standard input, and may keep that open.
const input = () => new Promise((done) => {
  let text = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (part) => {
    text += part;
    const data = parse(text);
    if (data) done(data);
  });
  process.stdin.on('end', () => done(parse(text) || {}));
  process.stdin.on('error', () => done(parse(text) || {}));
  setTimeout(() => done(parse(text) || {}), 2000).unref();
});

// Runs before and after each model request, and when the work ends.
async function hook() {
  let reply = {};
  if (Date.now() - changed(file('checked')) > (OWN_RELAY ? OWN_CHECK_MS : CHECK_MS)) background('check');
  try {
    const event = await input();
    const model = event.modelName || 'gemini';
    const added = count(event, model);
    if (event.hookEventName === 'Stop' && (added > 0 || read(file('waiting.txt')))) {
      touch('flush');
      background('flush'); // Flush quickly at turn end so closing a laptop never strands rows overnight.
    } else if (added > 0) {
      background('send'); // Antigravity never waits for the internet.
    }
    // Work that is already running may finish, with its helpers.
    const helper = event.rootConversationId && event.rootConversationId !== event.conversationId;
    if (event.hookEventName === 'PreInvocation' && !event.invocationNum && !helper) {
      // The owner may have given more Pros, or the last ones were used up since then.
      let reason = paused(model);
      if (reason || Date.now() - changed(file('pause.json')) > SLOW_MS) {
        await getPause(Number(process.env.FAMILY_COUNTER_PAUSE_MS || 7000)).catch(() => {});
        reason = paused(model);
      }
      if (reason) {
        reply = { injectSteps: [{ errorMessage: { userMessage: reason } }], terminationBehavior: 'terminate' };
      }
    }
  } catch {
    // If anything goes wrong, let Antigravity carry on as normal.
  }
  process.stdout.write(JSON.stringify(reply), () => process.exit());
}

const SLEEP = new Int32Array(new SharedArrayBuffer(4));
const rm = (f, opts) => { try { fs.rmSync(f, { force: true, maxRetries: 5, retryDelay: 50, ...opts }); } catch {} };

function retryFs(fn) {
  for (let i = 0; ; i++) {
    try { return fn(); } catch (err) {
      if (i > 4 || !/^(EBUSY|EPERM|EACCES)$/.test(err && err.code)) throw err;
      Atomics.wait(SLEEP, 0, 0, 40 * (i + 1));
    }
  }
}

function save(target, text) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    retryFs(() => fs.renameSync(tmp, target));
  } catch (err) {
    rm(tmp);
    throw err;
  }
}

// Files that Antigravity or the computer may be using are written atomically and only when they change.
const write = (f, text) => read(f) !== text && (save(f, text), true);

// Takes a lock file, first moving aside one older than staleMs that a crashed run left behind.
// Returns the unique owner token so unlock() never deletes another active process's lock after laptop sleep.
function tryLock(lock, staleMs) {
  try { fs.mkdirSync(DIR, { recursive: true }); } catch {}
  if (Date.now() - (changed(lock) || Infinity) > staleMs) {
    const stale = `${lock}.stale.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
    try { fs.renameSync(lock, stale); rm(stale); } catch {}
  }
  const token = `${process.pid}:${crypto.randomBytes(6).toString('hex')}`;
  try { fs.writeFileSync(lock, token, { flag: 'wx' }); return token; } catch { return ''; }
}

const unlock = (lock, token) => { if (!token || read(lock) === token) rm(lock); };

// Short file lock so concurrent hooks (PostInvocation + Stop + background check) never double-count the same chat.
// Waiters give up after `ms`, but a lock is only broken after a minute, so a slow count() is never run twice at once.
function withLock(name, ms, fn, fallback) {
  const lock = file(name), end = Date.now() + ms;
  let token = '';
  while (!(token = tryLock(lock, 60000))) {
    if (Date.now() >= end) return fallback;
    Atomics.wait(SLEEP, 0, 0, 10);
  }
  try { return fn(); } finally { unlock(lock, token); }
}

// ------------------------------------------------------------ Protobuf / SQLite gen_metadata

function pbVarint(buf, pos) {
  let val = 0n, shift = 0n;
  while (pos < buf.length && shift < 64n) {
    const b = buf[pos++];
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [val, pos];
    shift += 7n;
  }
  return null;
}

function pbFields(buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) return null;
  const out = [];
  for (let pos = 0; pos < buf.length;) {
    const tag = pbVarint(buf, pos);
    if (!tag) return null;
    const field = Number(tag[0] >> 3n), wire = Number(tag[0] & 7n);
    if (field <= 0 || field > 536870911) return null;
    const num = wire === 0 || wire === 2 ? pbVarint(buf, tag[1]) : [0n, tag[1]];
    if (!num) return null;
    pos = num[1];
    if (wire === 0) { out.push([field, wire, num[0]]); continue; }
    const len = wire === 2 ? Number(num[0]) : { 1: 8, 5: 4 }[wire]; // Other wire types are unknown.
    if (len === undefined || pos + len > buf.length) return null;
    out.push([field, wire, buf.subarray(pos, pos + len)]);
    pos += len;
  }
  return out;
}

// The last value of a field, as protobuf reads a repeated singular field.
const pbLast = (fields, field, wire = 2) => fields?.findLast(([f, w]) => f === field && w === wire)?.[2];

const safeToken = (big) => (typeof big === 'bigint' && big >= 0n && big <= 1000000000n ? Number(big) : 0);
const safeStr = (buf) => {
  if (!Buffer.isBuffer(buf) || !buf.length || buf.length > 80) return '';
  const s = buf.toString('utf8').trim();
  return /^[\x20-\x7e]+$/.test(s) ? s : '';
};

// Decodes token counts, served model ID, timestamp and step indices from gen_metadata.data.
// Never reads prompt or message content; returns null on unknown/corrupt bytes so callers fall back safely.
function decodeGenMetadata(raw) {
  const top = pbFields(raw instanceof Uint8Array ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength) : null);
  const chat = pbFields(pbLast(top, 1));
  if (!chat) return null;
  const text = (field) => chat.reduce((s, [f, w, v]) => (f === field && w === 2 && safeStr(v)) || s, '');
  const model = text(19) || text(21) || text(22);
  const usageBuf = pbLast(chat, 4);
  const usage = usageBuf ? (usageBuf.length ? pbFields(usageBuf) : []) : [];
  if (!usage || (!usageBuf && !model)) return null;
  let ts = 0;
  for (const [f, w, v] of chat) {
    const time = f === 9 && w === 2 && v.length && pbFields(pbLast(pbFields(v), 4));
    if (!time) continue;
    const ms = Number(pbLast(time, 1, 0) ?? 0n) * 1000 + Math.floor(Number(pbLast(time, 2, 0) ?? 0n) / 1e6);
    if (ms >= MIN_VALID_TS && ms <= Date.now() + 300000) ts = ms;
  }
  const steps = [];
  const addStep = (big) => { const n = Number(big); if (Number.isSafeInteger(n)) steps.push(n); };
  for (const [f, w, v] of top) {
    if (f === 2 && w === 0) addStep(v);
    else if (f === 2 && w === 2) for (let p = 0, r; p < v.length && (r = pbVarint(v, p)); p = r[1]) addStep(r[0]); // Packed.
  }
  const token = (field) => safeToken(pbLast(usage, field, 0));
  const rawInput = token(2), input = rawInput + token(4), cached = token(5), output = token(3) || (token(9) + token(10));
  return { model, input, rawInput, cached, output, ts, steps, hasUsage: input > 0 || cached > 0 || output > 0 };
}

function warnNoSqlite() {
  try {
    require('node:sqlite');
  } catch {
    console.error('Warning: Node.js ' + process.version + ' does not include node:sqlite (needs 22.13+ or Antigravity).');
  }
}

function withDb(db, fn, fallback = null) {
  if (!db || !changed(db)) return fallback;
  let base;
  try {
    base = new (require('node:sqlite').DatabaseSync)(db, { readOnly: true, timeout: 1000 });
    try { base.exec('PRAGMA busy_timeout = 1000'); } catch {}
    return fn(base);
  } catch {
    return fallback;
  } finally {
    if (base) try { base.close(); } catch {}
  }
}

function readGenRows(db, afterIdx = -1) {
  const specific = (name) => (name && !GENERIC_MODEL.test(name) ? name : '');
  return withDb(db, (base) => {
    const raw = base.prepare('SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx').all(afterIdx);
    let lastModel = afterIdx >= 0 && raw.length
      ? base.prepare('SELECT data FROM gen_metadata WHERE idx <= ? ORDER BY idx DESC LIMIT 3').all(afterIdx)
          .map((p) => decodeGenMetadata(p.data)?.model).find((m) => specific(m)) || ''
      : '';
    const rows = [];
    for (const r of raw) {
      const d = decodeGenMetadata(r.data);
      if (!d) continue;
      if (specific(d.model) || (!lastModel && d.model)) lastModel = d.model;
      rows.push({ idx: Number(r.idx), ...d, inheritedModel: d.model ? '' : lastModel });
    }
    return { rows, lastModel };
  }, null);
}

const maxGenIdx = (db) => withDb(db, (base) => {
  const m = base.prepare('SELECT max(idx) AS m FROM gen_metadata').get()?.m;
  return m !== null && Number.isFinite(Number(m)) ? Number(m) : -1;
}, -1);

// How far the file of a chat was read, and how many requests were counted with and without tokens.
const chatKey = (id) => String(id || 'none').replace(/[^\w-]/g, '') || 'none';
const place = (id) => file('chat-' + chatKey(id));
const CURSOR = { end: 0, line: null, step: -1, genIdx: -1, stepTs: [], genSigs: [], trSigs: [], sawTokens: false, file: '', since: 0, last: 0, counted: 0, blank: 0 };
const counts = (id) => ({ ...CURSOR, ...parse(read(place(id))) });
const SIG_WINDOW_MS = 600000;
const tokenSig = (inp, cached, out) => `${inp},${cached},${out}`;
function takeSig(bag, ts, a, b, matchSteps = null) {
  const i = bag.findIndex(([bt, ba, bb, steps]) => Math.abs(ts - bt) <= SIG_WINDOW_MS && [ba, bb].some((s) => s === a || s === b)
    && !(matchSteps && steps?.length && !matchSteps.some((s) => steps.includes(s))));
  return i >= 0 && bag.splice(i, 1).length > 0;
}
const tokenNums = (row) => [row.input_tokens, row.cache_creation_input_tokens, row.cache_write_tokens, row.cache_read_tokens, row.output_tokens].filter(Number.isFinite);
const hasTokenFields = (row) => tokenNums(row).some((n) => n >= 0);
const hasTokens = (row) => tokenNums(row).some((n) => n > 0);
const parseRow = (line) => { const row = line.includes('_tokens"') && parse(line); return row && typeof row === 'object' ? row : null; };
// Records timestamps of non-token steps (TOOL_CALL/TOOL_RESULT) too, without JSON-parsing large tool payloads.
function noteStep(line, map) {
  if (!line || !line.includes('"step_index"') || !line.includes('"created_at"')) return;
  const s = /"step_index"\s*:\s*(\d+)/.exec(line), ts = s && Date.parse(/"created_at"\s*:\s*"([^"]+)"/.exec(line)?.[1]);
  if (ts) map.set(Number(s[1]), ts);
}
const linesOf = (buf) => { const nl = buf.lastIndexOf(0x0a); return nl < 0 ? [] : buf.subarray(0, nl).toString('utf8').split('\n'); };
// The byte just after the first n lines, found in the raw bytes so that odd UTF-8 can't shift it.
const afterLine = (buf, n) => { let at = 0; while (n-- > 0) at = buf.indexOf(0x0a, at) + 1; return at; };
const jsonls = (dir) => list(dir).filter((f) => f.isFile() && f.name.endsWith('.jsonl'));
const size = (f) => { try { return fs.statSync(f).size; } catch { return 0; } };
const realPath = (p) => { try { return p ? (fs.realpathSync.native || fs.realpathSync)(p) : ''; } catch { return p || ''; } };
const pathKey = (p) => (process.platform === 'win32' ? String(p || '').toLowerCase() : String(p || ''));
const samePath = (a, b) => Boolean(a && b) && pathKey(a) === pathKey(b);

function fullTranscript(chat) {
  if (!chat) return '';
  let st = null;
  try { st = fs.statSync(chat); } catch {}
  const baseDir = st?.isDirectory() ? chat : path.dirname(chat);
  const logsDir = path.basename(path.dirname(baseDir)) === 'chunks' ? path.dirname(path.dirname(baseDir)) : baseDir;
  const full = path.join(logsDir, 'transcript_full.jsonl'), chunks = path.join(logsDir, 'chunks', 'transcript_full');
  if (changed(full)) return realPath(full);
  if (jsonls(chunks).length) return realPath(chunks);
  const compactChunks = path.join(logsDir, 'chunks', 'transcript');
  if (baseDir !== logsDir && jsonls(compactChunks).length) return realPath(compactChunks);
  return realPath(chat);
}

function readFileSlice(fullPath, start, len) {
  if (len <= 0) return Buffer.alloc(0);
  let fd;
  try {
    fd = fs.openSync(fullPath, 'r');
    const buf = Buffer.allocUnsafe(len);
    let got = 0;
    for (let n; got < len && (n = fs.readSync(fd, buf, got, len - got, start + got)); got += n);
    return buf.subarray(0, got);
  } catch {
    return Buffer.alloc(0);
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

// Reads only [fromByte, min(total, limitByte)) of a transcript file or sorted chunk folder (a file is a folder of one).
function readTranscriptRange(chat, fromByte = 0, limitByte = Infinity) {
  let files = [];
  try {
    const st = fs.statSync(chat);
    files = st.isDirectory()
      ? jsonls(chat).map((f) => path.join(chat, f.name)).sort().map((p) => ({ p, size: size(p) }))
      : [{ p: chat, size: st.size }];
  } catch {}
  const total = files.reduce((s, f) => s + f.size, 0);
  const shrunk = total > 0 && fromByte > total;
  const startByte = shrunk || fromByte < 0 ? 0 : fromByte;
  const endByte = Math.min(total, limitByte);
  const parts = [];
  let offset = 0;
  for (const f of files) {
    const from = Math.max(startByte, offset), to = Math.min(endByte, offset + f.size);
    if (to > from) parts.push(readFileSlice(f.p, from - offset, to - from));
    offset += f.size;
  }
  return { total, startByte, buf: parts.length === 1 ? parts[0] : Buffer.concat(parts), shrunk };
}

function findDbForChat(chatPath, id) {
  if (!id) return '';
  if (chatPath) {
    const norm = path.resolve(chatPath), idx = pathKey(norm).lastIndexOf(pathKey(path.sep + 'brain' + path.sep + id + path.sep));
    const candidate = idx > 0 && path.join(norm.slice(0, idx), 'conversations', id + '.db');
    if (candidate && changed(candidate)) return candidate;
  }
  return conversationRoots().map((root) => path.join(root.dir, 'conversations', id + '.db')).find(changed) || '';
}

// Saves the numbers of new requests as [time, model, input, cached, output].
// Reads SQLite gen_metadata protobuf first when available (getting exact served model + billed tokens),
// and falls back to transcript_full.jsonl (including chunked logs) with strict cross-source dedup.
function count(event, model, opts = {}) {
  const id = event.conversationId, key = chatKey(id);
  return withLock('count-' + key + '.lock', 2000, () => {
    const chat = fullTranscript(event.transcriptPath);
    const db = opts.db || findDbForChat(chat, id);
    const saved = parse(read(place(id)));
    const known = { ...CURSOR, ...saved };
    let migrated = false;
    if (!saved || !Number.isInteger(saved.genIdx)) {
      const seen = load('chats.json'), entry = seen[id] || seen[key];
      if (saved || entry) known.genIdx = Number.isInteger(entry?.genIdx) ? entry.genIdx : maxGenIdx(db);
      migrated = Boolean(saved || entry);
    }
    const installSince = Number(read(file('since'))) || 0;
    const maxTime = Number(opts.maxTime) || 0;
    const switched = Boolean(known.file && chat && !samePath(realPath(known.file), chat));
    // known.step is a monotonic high-water mark across turns; within a single batch, compare against prevStep.
    const see = (steps) => { for (const s of steps) if (s > known.step) known.step = s; };
    const stepTimes = new Map(known.stepTs);
    const note = (row) => {
      const ts = Date.parse(row.created_at);
      if (Number.isFinite(row.step_index) && ts) stepTimes.set(row.step_index, ts);
      if (hasTokenFields(row) && (ts || Date.now()) >= installSince) known.sawTokens = true;
      return ts;
    };

    let baseLine = Number.isInteger(known.line) ? known.line : 0;
    const fromByte = switched ? 0 : Number(known.end) || 0;
    // One-time bootstrap for legacy cursors that saved byte `end` without `line`/`step`.
    if (!switched && known.line === null && fromByte > 0) {
      const probe = readTranscriptRange(chat, 0, fromByte);
      if (probe.total > 0 && fromByte <= probe.total) {
        const prefix = linesOf(probe.buf);
        baseLine = prefix.length;
        if (known.step < 0) {
          for (const row of prefix.map(parseRow).filter(Boolean)) {
            const ts = note(row);
            if (!hasTokens(row)) continue;
            see(Number.isFinite(row.step_index) ? [row.step_index] : []);
            if (ts) known.last = Math.max(known.last, ts);
          }
        }
      }
    }

    const tail = readTranscriptRange(chat, fromByte);
    const reset = switched || tail.shrunk;
    if (reset) {
      baseLine = 0;
      known.sawTokens = false;
      if (known.last) known.since = Math.max(known.since, known.last + 1);
    }
    const newLines = linesOf(tail.buf);
    const newRows = newLines.map((line) => (noteStep(line, stepTimes), parseRow(line)));
    newRows.forEach((row) => row && note(row));

    const gen = db ? readGenRows(db, known.genIdx) : null;
    const genRows = gen ? gen.rows : [];
    // Only a gen row without its own time and no known step time needs the older part of the transcript.
    if (tail.startByte > 0 && genRows.some((g) => !g.ts && g.steps.length && !g.steps.some((s) => stepTimes.has(s)))) {
      linesOf(readTranscriptRange(chat, 0, tail.startByte).buf).forEach((l) => noteStep(l, stepTimes));
    }
    const stepModel = new Map(genRows.flatMap((g) => {
      const m = g.model || g.inheritedModel;
      return m ? g.steps.map((s) => [s, m]) : [];
    }));
    const specific = (name) => (name && !GENERIC_MODEL.test(name) ? name : '');
    const trStepModel = new Map();
    for (const row of newRows) {
      if (row && Number.isFinite(row.step_index) && specific(String(row.model || ''))) trStepModel.set(row.step_index, String(row.model));
    }
    const genSigs = known.genSigs.slice(), trSigs = known.trSigs.slice();
    const rows = [];
    let genChanged = false;

    // 1. Primary source: SQLite gen_metadata protobuf rows (exact served model, retries, subagents, IDE).
    const dbAt = genRows.length ? Math.max(changed(db + '-wal'), changed(db)) || Date.now() : 0;
    const prevStep = known.step, genSteps = new Set();
    for (const g of genRows) {
      const ts = g.ts || g.steps.map((s) => stepTimes.get(s)).find(Boolean) || dbAt;
      if (maxTime && ts > maxTime) break; // Leave fresh active-chat rows for hooks first.
      known.genIdx = Math.max(known.genIdx, g.idx);
      genChanged = true;
      if (!g.hasUsage) continue;
      if (ts < installSince) { see(g.steps); continue; }
      const rawSig = tokenSig(g.rawInput, g.cached, g.output);
      const fullSig = tokenSig(g.input, g.cached, g.output);
      if (g.steps.length && g.steps.every((s) => s <= prevStep)) {
        takeSig(trSigs, ts, rawSig, fullSig, g.steps);
        continue; // Already counted via transcript before SQLite flushed.
      }
      g.steps.forEach((s) => genSteps.add(s));
      see(g.steps);
      if (takeSig(trSigs, ts, rawSig, fullSig)) continue; // Already counted via transcript (missing or +1 shifted step_index).
      const resolvedGen = specific(g.model) || g.steps.map((s) => trStepModel.get(s)).find(Boolean)
        || specific(model) || specific(g.inheritedModel) || g.model || g.inheritedModel || gen.lastModel || model;
      rows.push([ts, resolvedGen, g.input, g.cached, g.output]);
      genSigs.push([ts, rawSig, fullSig, g.steps]);
    }

    // 2. Fallback / secondary source: newly appended transcript lines, skipping steps covered by gen_metadata.
    const minTime = Math.max(known.since, installSince), trSeen = new Set();
    let done = newLines.length;
    for (let i = 0; i < newLines.length; i++) {
      const row = newRows[i];
      if (!row || !hasTokens(row)) continue;
      const ts = Date.parse(row.created_at), effTs = ts || Date.now();
      if (maxTime && effTs > maxTime) { done = i; break; }
      const rawIn = Math.max(0, Number(row.input_tokens) || 0);
      const fullIn = rawIn + Math.max(0, Number(row.cache_creation_input_tokens || row.cache_write_tokens) || 0);
      const cached = Math.max(0, Number(row.cache_read_tokens) || 0);
      const out = Math.max(0, Number(row.output_tokens) || 0);
      const rawSig = tokenSig(rawIn, cached, out), fullSig = tokenSig(fullIn, cached, out);
      const step = Number.isFinite(row.step_index) ? row.step_index : null;
      if (step !== null) {
        if (effTs < installSince) continue;
        if (step <= prevStep || genSteps.has(step) || trSeen.has(step)) { takeSig(genSigs, effTs, rawSig, fullSig, [step]); continue; }
        trSeen.add(step);
      } else if (ts ? ts < minTime : reset || Date.now() < minTime) {
        continue;
      }
      if (takeSig(genSigs, effTs, rawSig, fullSig)) continue;
      if (step !== null) see([step]); // Advance only after signature dedup so +1 shifted transcript steps don't mask Turn N+1 gen_metadata.
      const rawModel = String(row.model || '');
      const resolved = specific(rawModel) || stepModel.get(step) || (gen && gen.lastModel) || specific(model) || rawModel || model;
      rows.push([effTs, resolved, fullIn, cached, out]);
      trSigs.push([effTs, rawSig, fullSig, step === null ? [] : [step]]);
    }
    if (tail.total > 0) {
      known.end = tail.startByte + afterLine(tail.buf, done);
      known.line = baseLine + done;
      known.file = chat;
    }

    known.counted += rows.length;
    const hadGenTokens = genRows.some((r) => r.hasUsage) || (known.genIdx >= 0 && known.counted > 0);
    if (hadGenTokens || (tail.total > 0 && (rows.length || (!reset && saved && saved.sawTokens === undefined && known.counted > 0)))) {
      known.sawTokens = true;
    }
    for (const row of rows) known.last = Math.max(known.last, row[0]);
    known.stepTs = [...stepTimes].slice(-60);
    const sigCutoff = Math.max(Date.now(), known.last) - SIG_WINDOW_MS;
    known.genSigs = genSigs.filter((e) => e[0] >= sigCutoff).slice(-40);
    known.trSigs = trSigs.filter((e) => e[0] >= sigCutoff).slice(-40);

    // Without numbers in either source, count the request itself so the bot detects schema changes.
    if (event.hookEventName === 'PostInvocation' && !rows.length && !genRows.some((r) => r.hasUsage)
      && !(known.sawTokens && (tail.total > 0 || known.genIdx >= 0))) {
      rows.push([Date.now(), model, 0, 0, 0]);
      known.blank++;
    }
    if (rows.length && !withLock('queue.lock', 2000, () => (
      fs.appendFileSync(file('waiting.txt'), rows.map((r) => JSON.stringify([...r, crypto.randomBytes(4).toString('hex')]) + '\n').join('')), true
    ), false)) return -1;
    if (tail.total > 0 || rows.length || genChanged || migrated) write(place(id), JSON.stringify(known));
    return rows.length;
  }, -1);
}

// Why these models are paused for this person, or nothing.
function paused(model) {
  const until = Number((load('pause.json')[kind(model)] || {}).until) * 1000;
  if (!(Date.now() < until)) return '';
  return 'You have used all of your share of the family plan for ' + (kind(model) === 'gemini' ? 'Gemini' : 'Claude and GPT')
    + '. It is paused for you until ' + new Date(until).toLocaleString('en', { weekday: 'short', day: 'numeric', month: 'short',
    hour: 'numeric', minute: '2-digit' }) + '. Ask the owner of the plan if you need more.';
}

// ------------------------------------------------------------ In the background

const relayUrl = (url) => {
  if (!relayBase || !url) return url;
  try {
    const u = new URL(String(url)), m = /\/([^/]+(?:\/json)?)$/.exec(u.pathname);
    return m ? relayBase + '/' + m[1] + u.search : url;
  } catch { return url; }
};

async function ask(url, options = {}, ms) {
  const headers = { ...(options.headers || {}) };
  if (relayToken) headers.Authorization = 'Bearer ' + relayToken;
  const response = await fetch(relayUrl(url), { ...options, headers, signal: AbortSignal.timeout(ms) });
  if (!response.ok) { const err = new Error('error ' + response.status); err.status = response.status; throw err; }
  return response.text();
}

async function send(lines = [], info = about(), maxRows = OWN_RELAY ? OWN_ROWS : ROWS, maxBytes = OWN_RELAY ? OWN_MAX_BYTES : 3600) {
  const base = parse(info) || {}, nowMin = Date.now() / 60000, use = [];
  let body = JSON.stringify({ ...base, use }), consumed = 0;
  for (const line of lines) {
    if (use.length >= maxRows) break;
    const row = Array.isArray(line) ? line : parse(line);
    if (!Array.isArray(row) || !Number.isFinite(row[0])) { consumed++; continue; }
    const wire = [Math.max(0, Math.round((nowMin - row[0]) * 100) / 100), ...row.slice(1)];
    const next = JSON.stringify({ ...base, use: [...use, wire] });
    if (use.length && Buffer.byteLength(next) > maxBytes) break;
    use.push(wire);
    body = next;
    consumed++;
  }
  try {
    await ask(CONFIG.url, { method: 'POST', body }, 30000);
  } catch (err) {
    if (err && err.status === 413 && maxBytes > 3600) return send(lines, info, ROWS, 3600);
    throw err;
  }
  return consumed;
}

// The messages that wait on the relay, oldest first.
const receive = async (url, ms, since = '12h') => (await ask(url + '/json?poll=1&since=' + since, {}, ms)).split('\n').map(parse)
  .filter((line) => line && line.event === 'message').map((line) => line.message);

async function getPause(ms) {
  const last = (await receive(CONFIG.url + '-pause', ms, 'latest')).pop();
  if (last) {
    if (parse(last)) save(file('pause.json'), last);
    return;
  }
  // If relay retention expired while the Mac mini slept, keep unexpired local pauses until '{}' or expiry.
  if (!fs.existsSync(DIR)) return;
  const nowSec = Date.now() / 1000;
  save(file('pause.json'), JSON.stringify(Object.fromEntries(Object.entries(load('pause.json')).filter(([, v]) => Number(v?.until) > nowSec))));
}

// ------------------------------------------------------------ Background scan (2 min own relay / 5 min ntfy.sh)

const SYNC_MS = Number(process.env.FAMILY_COUNTER_SYNC_MS ?? (process.env.FAMILY_COUNTER_BATCH_MS ? 0 : 3600000));

function conversationRoots() {
  const dirs = [], seen = new Set();
  const add = (root, dir) => {
    const real = realPath(dir), key = pathKey(real);
    if (real && changed(real) && !seen.has(key)) { seen.add(key); dirs.push({ root, dir: real }); }
  };
  list(GEMINI).filter((d) => /^antigravity[\w-]*$/.test(d.name) && !/backup/i.test(d.name))
    .forEach(({ name }) => add(name, path.join(GEMINI, name)));
  const homeCfg = path.join(os.homedir(), '.config'), xdg = process.env.XDG_CONFIG_HOME || homeCfg;
  add('antigravity-config', path.join(xdg, 'antigravity'));
  if (xdg !== homeCfg) add('antigravity-config', path.join(homeCfg, 'antigravity'));
  return dirs;
}

function changedPath(p) {
  try {
    const st = p && fs.statSync(p);
    return !st ? 0 : st.isDirectory() ? jsonls(p).reduce((m, f) => Math.max(m, changed(path.join(p, f.name))), st.mtimeMs) : st.mtimeMs;
  } catch { return 0; }
}

// Every chat on this computer, with its database and with the file that has the tokens.
function chats(seen = {}, limit = 0) {
  const seenChats = new Set(), found = [];
  for (const { root, dir } of conversationRoots()) {
    for (const f of list(path.join(dir, 'conversations')).filter((e) => e.name.endsWith('.db'))) {
      const id = f.name.slice(0, -3);
      if (seenChats.has(id)) continue;
      seenChats.add(id);
      const db = path.join(dir, 'conversations', f.name), folder = path.join(dir, 'brain', id);
      const cachedTr = typeof seen[id]?.tr === 'string' ? fullTranscript(seen[id].tr) : '';
      const tr = (cachedTr && changedPath(cachedTr)) ? cachedTr : transcript(folder);
      found.push({ root, id, db, tr, at: Math.max(changed(db), changed(db + '-wal'), changedPath(tr)), folder });
      if (limit && found.length >= limit) return found;
    }
  }
  return found;
}

function transcript(folder, depth = 0) {
  for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
    const here = path.join(folder, name);
    if (changed(here)) return here;
  }
  for (const sub of [path.join('chunks', 'transcript_full'), path.join('chunks', 'transcript')]) {
    const dir = path.join(folder, sub);
    if (jsonls(dir).length) return dir;
  }
  if (depth < 4) {
    for (const dir of list(folder).filter((f) => f.isDirectory() && f.name !== 'chunks')) {
      const found = transcript(path.join(folder, dir.name), depth + 1);
      if (found) return found;
    }
  }
  return '';
}

// How many requests Antigravity itself has written down for a chat. Reads only their number.
const requests = (db) => withDb(db, (base) => base.prepare('SELECT count(*) AS n FROM gen_metadata').get().n, null);
const PROBLEMS = ['broken', 'tokens', 'missed'];
const state = () => {
  const states = Object.values(load('states.json'));
  return PROBLEMS.find((problem) => states.includes(problem)) || 'ok';
};

// Compares what Antigravity did in each chat since the last check with what was counted, and counts what was missed.
function compare() {
  const seen = load('chats.json'), states = load('states.json');
  const since = Number(read(file('since'))) || 0, now = Date.now();
  const activeGraceMs = (process.env.FAMILY_COUNTER_ACTIVE_GRACE_MS !== undefined || process.env.FAMILY_COUNTER_IDLE_MS === '0')
    ? ACTIVE_GRACE_MS : (OWN_RELAY ? OWN_ACTIVE_GRACE_MS : ACTIVE_GRACE_MS);
  let late = 0;
  const allChats = chats(seen);
  const liveIds = new Set(allChats.map((c) => c.id)), liveKeys = new Set(allChats.map((c) => chatKey(c.id)));
  allChats.forEach((c) => {
    if (c.tr && seen[c.id] && seen[c.id].tr !== c.tr) seen[c.id].tr = c.tr;
    if (seen[c.id] && !Number.isInteger(seen[c.id].genIdx) && c.at === seen[c.id].at) seen[c.id].genIdx = maxGenIdx(c.db);
  });
  allChats.filter((chat) => chat.at > since && chat.at !== (seen[chat.id] || {}).at)
    .sort((a, b) => a.at - b.at)
    .forEach(({ root, id, db, tr, at }) => {
      const idle = now - at > IDLE_MS;
      const before = { made: 0, counted: 0, blank: 0, late: 0, ...seen[id], ...(tr ? { tr } : {}) };
      const { counted, blank } = counts(id);
      const missed = count({ conversationId: id, transcriptPath: tr }, 'gemini', { db, maxTime: idle ? 0 : now - activeGraceMs });
      if (missed < 0) return;
      late += missed;
      if (!idle) {
        if (missed > 0) seen[id] = { ...before, counted: before.counted + missed, late: before.late + missed };
        return;
      }
      const work = {
        counted: counted - before.counted, blank: blank - before.blank, late: before.late + missed,
        made: (requests(db) ?? before.made) - before.made,
      };
      const result = work.counted > 0 ? 'ok' : work.late >= ENOUGH ? 'missed' : work.blank >= ENOUGH ? 'tokens'
        : work.made - work.late - work.blank >= ENOUGH ? 'broken' : null;
      seen[id] = result ? { ...before, at, made: before.made + work.made, counted: counted + missed, blank, late: 0 }
        : { ...before, at, counted: before.counted + missed, late: work.late };
      if (result) states[root] = result;
    });
  const staleCutoff = now - MAX_QUEUE_AGE_MS;
  for (const id of Object.keys(seen)) if (!liveIds.has(id) && (seen[id]?.at || 0) < staleCutoff) delete seen[id];
  for (const e of list(DIR)) {
    if (e.isFile() && e.name.startsWith('chat-') && !liveKeys.has(e.name.slice(5)) && changed(file(e.name)) < staleCutoff) rm(file(e.name));
  }
  save(file('chats.json'), JSON.stringify(seen));
  save(file('states.json'), JSON.stringify(states));
  return late;
}

const pending = () => read(file('waiting.txt')) || read(file('sending.txt')) || fs.existsSync(file('moving.txt'))
  || read(file('reported')) !== about();

async function check(fromUpdated = false) {
  const lock = file('check.lock'), token = tryLock(lock, 180000);
  if (!token) return;
  let needSend = false, fast = false;
  try {
    touch('checked');
    if (process.platform === 'darwin' && !fromUpdated && fs.existsSync(PLIST) && !fs.existsSync(file('plist-loaded'))) register();
    if (!SYNC_MS || Date.now() - changed(file('synced')) >= SYNC_MS) {
      if (await update().catch(() => {})) {
        unlock(lock, token);
        background('updated');
        return; // First, because an update can repair whatever is wrong below.
      }
      await getPause(30000).catch(() => {});
      if (read(lock) !== token) return; // Woke from sleep or counter was removed mid-poll.
      touch('synced');
    }
    const late = compare();
    fast = fromUpdated || late > 0;
    needSend = Boolean(late || pending());
  } finally {
    unlock(lock, token);
  }
  if (needSend) await sendWaiting(fast);
}

let computer = '';
function computerId() {
  if (computer) return computer;
  const saved = read(file('computer')).trim();
  if (/^[0-9a-f]{8}$/i.test(saved)) return (computer = saved);
  computer = crypto.randomBytes(4).toString('hex');
  try { save(file('computer'), computer); } catch {}
  return computer;
}

const about = () => JSON.stringify({ computer: computerId(), system: SYSTEM, version: CONFIG.version, state: state() });

// ------------------------------------------------------------ Updates

// Takes the newest version that the family's computer has signed, if it is newer than this one and works.
async function update() {
  const found = {};
  (await receive(CONFIG.updates, 30000)).map(parse)
    .filter((piece) => piece && piece.version > CONFIG.version && Number.isInteger(piece.of) && piece.of > 0 && piece.of <= 20
      && Number.isInteger(piece.part) && piece.part >= 0 && piece.part < piece.of && typeof piece.data === 'string')
    .forEach((piece) => { (found[piece.version] = found[piece.version] || Array(piece.of).fill(''))[piece.part] = piece.data; });
  const next = file('next.js');
  for (const version of Object.keys(found).map(Number).sort((a, b) => b - a)) {
    if (found[version].includes('')) continue;
    if (read(file('failed')) === String(version) && Date.now() - changed(file('failed')) < 3600000) return;
    let release = null;
    try {
      release = parse(zlib.gunzipSync(Buffer.from(found[version].join(''), 'base64'), { maxOutputLength: 1e6 }).toString());
    } catch {}
    if (!release || typeof release.program !== 'string' || typeof release.signature !== 'string' || !signed(version, release)) continue;
    const config = 'const CONFIG = ' + JSON.stringify({ ...CONFIG, version }) + ';';
    fs.writeFileSync(next, release.program.replace('const CONFIG = {};', () => config));
    let ok = false;
    try { ok = works(next); } catch {}
    if (ok) {
      retryFs(() => fs.copyFileSync(__filename, file('previous.js')));
      retryFs(() => fs.renameSync(next, __filename));
      return true;
    }
    save(file('failed'), String(version));
    rm(next);
    return;
  }
}

// The new version starts its work here. It can change how it runs, which may stop the check that installed it.
async function updated() {
  [file('states.json'), file('synced')].forEach((f) => rm(f));
  const reload = register(true);
  await check(true);
  if (reload) detach('sh', reload);
}

const signed = (version, { program, signature }) => {
  try { return crypto.verify('sha256', Buffer.from(version + '\n' + program), CONFIG.key, Buffer.from(signature, 'base64')); }
  catch { return false; }
};

// Tries a new version before it replaces this one: a made-up request in an empty home folder, and the connection.
function works(program) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'family-counter-'));
  const hookEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(home|userprofile)$/i.test(k))),
    HOME: home, USERPROFILE: home,
  };
  const run = (task, env, text = '') => spawnSync(process.execPath, [program, task],
    { env, input: text, timeout: 60000, encoding: 'utf8', windowsHide: true }).stdout;
  try {
    fs.mkdirSync(path.join(home, '.family-counter'));
    fs.writeFileSync(path.join(home, '.family-counter', 'checked'), '');
    fs.writeFileSync(path.join(home, '.family-counter', 'pause.json'), '{}');
    const event = JSON.stringify({ hookEventName: 'PreInvocation', modelName: 'gemini', invocationNum: 0 });
    return run('hook', hookEnv, event) === '{}' && /^works/.test(run('test', process.env));
  } finally {
    rm(home, { recursive: true });
  }
}

// The old version runs this in a new one. It must be able to look for the next update, and to check itself.
async function test() {
  await receive(CONFIG.updates, 30000);
  chats({}, 1).forEach(({ db, tr }) => [requests(db), tr]);
  console.log('works');
}

// ------------------------------------------------------------ Sending

// Adds up the waiting requests of each minute and model as [minute, model, requests, input, cached, output, id].
// Deterministic per-bucket IDs ensure a crash or Windows EBUSY before deleting moving.txt never double-counts rows.
function addUp() {
  const drain = () => {
    const sums = {}, seen = new Set(read(file('sending.txt')).split('\n').map((l) => parse(l)?.[6]).filter(Boolean));
    for (const line of read(file('moving.txt')).split('\n')) {
      const r = parse(line);
      if (!Array.isArray(r) || !Number.isFinite(r[0]) || typeof r[1] !== 'string') continue;
      const exact = Math.round(r[0] / 600) / 100, name = r[1].slice(0, 40), key = Math.floor(r[0] / 60000) + '\n' + name;
      const b = (sums[key] = sums[key] || { row: [exact, name, 0, 0, 0, 0, ''], raw: [] });
      b.raw.push(line);
      b.row[0] = Math.min(b.row[0], exact);
      b.row[2]++;
      for (let i = 0; i < 3; i++) b.row[i + 3] += Number(r[i + 2]) || 0;
    }
    const out = Object.values(sums).filter(({ row, raw }) => (
      !seen.has((row[6] = crypto.createHash('sha256').update(raw.join('\n')).digest('hex').slice(0, 8)))
    ));
    if (out.length) fs.appendFileSync(file('sending.txt'), out.map(({ row }) => JSON.stringify(row) + '\n').join(''));
    rm(file('moving.txt'));
  };
  if (fs.existsSync(file('moving.txt')) && (drain(), fs.existsSync(file('moving.txt')))) return;
  if (withLock('queue.lock', 2000, () => {
    if (!read(file('waiting.txt'))) return false;
    try { retryFs(() => fs.renameSync(file('waiting.txt'), file('moving.txt'))); return true; } catch { return false; }
  }, false)) drain();
}

async function waitDelay(targetMs, flushMs) {
  for (const start = Date.now(); ;) {
    const left = start + (fs.existsSync(file('flush')) ? Math.min(targetMs, flushMs) : targetMs) - Date.now();
    if (left <= 0) return;
    await wait(Math.min(left, 1000));
  }
}

// Waits briefly to coalesce rapid bursts, then sends all waiting use (draining multi-chunk backlogs immediately on own relay).
async function sendWaiting(fast = false) {
  const lock = file('send.lock');
  if (fast) touch('flush');
  const token = tryLock(lock, SLOW_MS + 90000);
  if (!token) return; // Another one is already waiting (and will observe flush).
  const batchMs = process.env.FAMILY_COUNTER_BATCH_MS ? BATCH_MS : (OWN_RELAY ? OWN_BATCH_MS : BATCH_MS);
  const flushMs = (process.env.FAMILY_COUNTER_FLUSH_MS || process.env.FAMILY_COUNTER_BATCH_MS) ? FLUSH_MS : (OWN_RELAY ? OWN_FLUSH_MS : FLUSH_MS);
  const dailyCap = OWN_RELAY ? 5000 : 180, fastCap = OWN_RELAY ? 5000 : 220;
  try {
    let drainMore = false;
    do {
      const today = new Date().toISOString().slice(0, 10);
      const [day, sent] = read(file('sent')).split(' ');
      const already = day === today ? Number(sent) || 0 : 0;
      if (!drainMore) {
        if (!PAUSE_REFRESH_MS || Date.now() - changed(file('pause.json')) >= PAUSE_REFRESH_MS) await getPause(30000).catch(() => {});
        await waitDelay(already < dailyCap ? batchMs : SLOW_MS, already < fastCap ? flushMs : SLOW_MS);
        if (read(lock) !== token) return; // Another sender took over while the laptop was asleep.
        rm(file('flush'));
      } else {
        if (already >= dailyCap) await waitDelay(SLOW_MS, SLOW_MS);
        if (read(lock) !== token) return;
      }
      try { fs.utimesSync(lock, new Date(), new Date()); } catch { return; }
      addUp();
      const minMinute = (Date.now() - MAX_QUEUE_AGE_MS) / 60000;
      const rawNonEmpty = read(file('sending.txt')).split('\n').filter(Boolean);
      const rows = rawNonEmpty.filter((l) => { const r = parse(l); return Array.isArray(r) && Number.isFinite(r[0]) && r[0] >= minMinute; }).slice(-5000);
      if (rows.length !== rawNonEmpty.length) try { save(file('sending.txt'), rows.map((r) => r + '\n').join('')); } catch {}
      const now = about();
      if (!rows.length && read(file('reported')) === now) return;
      const sentCount = await send(rows, now);
      save(file('reported'), now);
      const remaining = rows.slice(sentCount);
      save(file('sending.txt'), remaining.map((r) => r + '\n').join(''));
      save(file('sent'), today + ' ' + (already + 1));
      drainMore = remaining.length > 0 && sentCount > 0 && OWN_RELAY;
    } while (pending());
  } catch {
    // Not sent. The numbers stay in sending.txt and go with the next request.
  } finally {
    unlock(lock, token);
  }
}

// ------------------------------------------------------------ Setup

function readHooks() {
  const text = read(HOOKS).trim(), hooks = text ? parse(text) : {};
  if (hooks) return hooks;
  console.error('Nothing was changed. Fix the JSON in ' + HOOKS + ' and try again.');
  process.exit(1);
}

const DARWIN_RELOAD = 'trap "" TERM; launchctl bootout "gui/$(id -u)/$1"; '
  + 'for i in 1 2 3 4 5 6 7 8 9 10; do if launchctl bootstrap "gui/$(id -u)" "$2"; then : > "$3"; exit 0; fi; '
  + '[ "$i" = 10 ] || sleep 0.4; done; rm -f "$3"; exit 1';

const schtasksBin = () => (process.env.PATH || '').split(path.delimiter)
  .map((dir) => path.join(dir, 'schtasks.exe')).find(changed) || 'schtasks';

// Makes Antigravity run the counter, and the computer the background check (2 min on own relay, 5 min on ntfy.sh).
function register(deferReload = false) {
  const hooks = readHooks();
  const run = [{ type: 'command', command: command(), timeout: 15 }];
  hooks['family-counter'] = Object.fromEntries(EVENTS.map((event) => [event, run]));
  write(HOOKS, JSON.stringify(hooks, null, 2) + '\n');
  const escape = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const checkMinutes = OWN_RELAY ? 2 : 5, checkSec = checkMinutes * 60;
  if (process.platform === 'darwin') {
    const xml = (text) => '<string>' + escape(text) + '</string>';
    const plistText = '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>\n<key>Label</key>' + xml(TASK)
      + '\n<key>ProgramArguments</key><array>' + [node(), COUNTER, 'check'].map(xml).join('') + '</array>\n'
      + '<key>EnvironmentVariables</key><dict><key>ELECTRON_RUN_AS_NODE</key>' + xml('1') + '</dict>\n'
      + '<key>StartInterval</key><integer>' + checkSec + '</integer>\n<key>AbandonProcessGroup</key><true/>\n</dict></plist>\n';
    const loaded = file('plist-loaded'), args = ['-c', DARWIN_RELOAD, '_', TASK, PLIST, loaded];
    if (write(PLIST, plistText) || !fs.existsSync(loaded)) {
      if (deferReload) return args;
      const res = spawnSync('sh', args);
      if (res.status !== 0) {
        console.error('Warning: macOS launchctl could not load the ' + checkMinutes + '-minute background check (status '
          + res.status + '). Re-run setup from a logged-in Mac Terminal session.');
      }
    }
  } else if (process.platform === 'win32') {
    // Windows would not run the task on battery without these settings, and without conhost, a black window would open.
    const minute = String((parseInt(computerId(), 16) || 0) % checkMinutes).padStart(2, '0');
    const task = '<?xml version="1.0" encoding="UTF-16"?>\r\n<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">'
      + '<Triggers><TimeTrigger><Repetition><Interval>PT' + checkMinutes + 'M</Interval></Repetition><StartBoundary>2026-01-01T00:' + minute
      + ':00</StartBoundary></TimeTrigger></Triggers><Settings><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>'
      + '<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><StartWhenAvailable>true</StartWhenAvailable></Settings>'
      + '<Actions><Exec><Command>conhost.exe</Command><Arguments>'
      + escape('--headless cmd /c ""' + file('run.cmd') + '" check"') + '</Arguments></Exec></Actions></Task>';
    if (read(file('task')) !== task) {
      fs.writeFileSync(file('task.xml'), '\ufeff' + task, 'utf16le');
      const made = spawnSync(schtasksBin(), ['/Create', '/F', '/TN', TASK, '/XML', file('task.xml')], { windowsHide: true });
      if (made.status === 0) save(file('task'), task);
      else console.error('Warning: Windows Task Scheduler could not register the ' + checkMinutes + '-minute background check (status ' + made.status + ').');
    }
  }
  return null;
}

function stopTask() {
  if (process.platform === 'darwin') spawnSync('launchctl', ['bootout', 'gui/' + (process.getuid ? process.getuid() : 501) + '/' + TASK]);
  if (process.platform === 'win32') spawnSync(schtasksBin(), ['/Delete', '/F', '/TN', TASK], { windowsHide: true });
}

function cmdPath(target) {
  const norm = String(target).replace(/\//g, '\\'), lower = norm.toLowerCase();
  for (const name of ['LOCALAPPDATA', 'APPDATA', 'USERPROFILE']) {
    const base = (process.env[name] || '').replace(/\//g, '\\').replace(/\\+$/, '');
    if (base && lower.startsWith(base.toLowerCase() + '\\')) return '%' + name + '%' + norm.slice(base.length).replace(/%/g, '%%');
  }
  return norm.replace(/%/g, '%%');
}

// Antigravity runs this. It has its own Node.js inside, so nobody has to install that.
function command() {
  const inside = process.versions.electron || process.env.ELECTRON_RUN_AS_NODE;
  if (process.platform === 'win32') {
    const run = file('run.cmd');
    // cmd.exe reads batch files in OEM codepage, so substitute env vars for user profile paths and escape '%'.
    write(run, '@echo off\r\nsetlocal\r\nset FAMILY_COUNTER_VIA_CMD=1\r\n' + (inside ? 'set ELECTRON_RUN_AS_NODE=1\r\n' : '')
      + '"' + cmdPath(process.execPath) + '" "%~dp0family-counter.js" %*\r\n');
    return '"' + run + '" hook';
  }
  const run = file('run'), shQuote = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
  write(run, '#!/bin/sh\n' + (inside ? 'export ELECTRON_RUN_AS_NODE=1\n' : '')
    + 'exec ' + shQuote(node()) + ' "$(dirname "$0")/family-counter.js" "$@"\n');
  try { fs.chmodSync(run, 0o700); } catch {}
  return (inside ? 'ELECTRON_RUN_AS_NODE=1 ' : '') + '"' + node() + '" "' + COUNTER + '" hook';
}

// The program that runs this. A link like /opt/homebrew/bin/node stays the same when Node.js is updated, and the real place may not.
function node() {
  const target = changed(process.execPath) && realPath(process.execPath);
  return (target && [...(process.env.PATH || '').split(path.delimiter), '/opt/homebrew/bin', '/usr/local/bin']
    .map((dir) => path.join(dir, 'node')).find((link) => changed(link) && realPath(link) === target)) || process.execPath;
}

async function setUp() {
  if (!CONFIG.url) return console.error('Use the file that the family bot sent you.');
  warnNoSqlite();
  const hooks = readHooks();
  fs.mkdirSync(DIR, { recursive: true });
  try { fs.chmodSync(DIR, 0o700); } catch {} // The counter holds this person's code.
  computerId();
  try {
    await send();
  } catch (err) {
    console.error('The counter is not set up, because it could not connect: ' + err.message);
    process.exitCode = 1;
    return;
  }
  if (fs.existsSync(HOOKS) && !hooks['family-counter']) fs.copyFileSync(HOOKS, HOOKS + '.backup');
  const prevCfg = parse(/const CONFIG = (\{.*\});/.exec(read(COUNTER))?.[1] || '');
  const prevTopic = typeof prevCfg?.url === 'string' ? prevCfg.url.split('/').pop() : '';
  if (prevTopic && prevTopic !== String(CONFIG.url).split('/').pop()) {
    [file('pause.json'), file('waiting.txt'), file('sending.txt'), file('moving.txt'), file('reported')].forEach((f) => rm(f));
  }
  const fromCopy = !samePath(path.resolve(__filename), path.resolve(COUNTER));
  if (fromCopy) save(COUNTER, fs.readFileSync(__filename, 'utf8'));
  // Only work from now on counts.
  save(file('since'), String(Date.now()));
  save(file('chats.json'), JSON.stringify(Object.fromEntries(chats().map(({ id, db, tr, at }) =>
    [id, { at, made: requests(db) || 0, genIdx: maxGenIdx(db), counted: counts(id).counted, blank: counts(id).blank, ...(tr ? { tr } : {}) }]))));
  touch('checked');
  [file('states.json'), file('failed'), file('task'), file('synced'), file('plist-loaded'), PLIST].forEach((f) => rm(f));
  register();
  console.log('Done. Restart Antigravity, and the family bot shows your share from now on.');
  if (fromCopy) console.log('You can now delete the downloaded copy at ' + __filename + ' (it contains your private counter token).');
}

function remove() {
  const hooks = readHooks();
  delete hooks['family-counter'];
  if (Object.keys(hooks).length) write(HOOKS, JSON.stringify(hooks, null, 2) + '\n');
  stopTask();
  [Object.keys(hooks).length ? '' : HOOKS, HOOKS + '.backup', PLIST].filter(Boolean).forEach((f) => rm(f));
  const deferCmdCleanup = (forceAll = false) => detach('cmd.exe', ['/d', '/s', '/c',
    forceAll ? '"ping -n 2 127.0.0.1 >nul & rd /s /q "%FC_DIR%""'
      : '"ping -n 2 127.0.0.1 >nul & del /f /q "%FC_DIR%\\run.cmd" >nul 2>nul & rd "%FC_DIR%" >nul 2>nul"'],
    { cwd: os.tmpdir(), windowsVerbatimArguments: true, env: { ...process.env, FC_DIR: DIR } });
  const viaRunCmd = process.platform === 'win32' && process.env.FAMILY_COUNTER_VIA_CMD === '1' && fs.existsSync(file('run.cmd'));
  if (viaRunCmd) {
    // Delete all state and secrets now, but leave run.cmd for 1s so an outer cmd.exe running run.cmd exits 0 cleanly.
    for (const e of list(DIR)) {
      if (e.name.toLowerCase() !== 'run.cmd') rm(file(e.name), { recursive: true });
    }
    deferCmdCleanup(false);
  } else {
    try {
      fs.rmSync(DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      if (process.platform === 'win32') deferCmdCleanup(true);
    }
  }
  console.log('Removed. Restart Antigravity.');
}

({ hook, send: () => sendWaiting(false), flush: () => sendWaiting(true), check, test, updated, remove }[process.argv[2]] || setUp)();
