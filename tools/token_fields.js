// Which token numbers Antigravity writes down for each request, to see if the counter misses any.
//
// Run it on a computer where big jobs run, while one is running. It needs Node.js 22.13 or newer (node -v).
//   Mac:      node --no-warnings token_fields.js > ~/family-genfields.txt
//   Windows:  node --no-warnings token_fields.js | Out-File -Encoding utf8 "$HOME\family-genfields.txt"
//
// It only reads, and prints the model and the numbers of the last 15 requests of the 3 newest chats. It never
// prints what someone wrote or the name of a chat. The counter uses the fields 2 and 4 (new input), 5 (cached
// input) and 3 (output), and field 9 only where 3 is missing.
'use strict';
const fs = require('fs'), path = require('path'), os = require('os');
let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  console.error('Node.js ' + process.version + ' is too old. This needs 22.13 or newer.');
  process.exit(1);
}

const root = path.join(os.homedir(), '.gemini');
const list = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };
const newest = list(root).filter((name) => /^antigravity[\w-]*$/.test(name) && !/backup/i.test(name))
  .map((name) => path.join(root, name, 'conversations'))
  .flatMap((dir) => list(dir).filter((name) => name.endsWith('.db')).map((name) => path.join(dir, name)))
  .map((db) => ({ db, at: Math.max(...[db, db + '-wal'].map((f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } })) }))
  .sort((a, b) => b.at - a.at).slice(0, 3);

function varint(buf, pos) {
  let value = 0n, shift = 0n;
  while (pos < buf.length && shift < 70n) {
    const byte = buf[pos++];
    value |= BigInt(byte & 127) << shift;
    if (!(byte & 128)) return [value, pos];
    shift += 7n;
  }
  return null;
}

// The fields of a protobuf message, as [number, wire type, value].
function fields(buf) {
  const out = [];
  for (let pos = 0; buf && pos < buf.length;) {
    const tag = varint(buf, pos);
    if (!tag) break;
    const field = Number(tag[0] >> 3n), wire = Number(tag[0] & 7n);
    const number = wire === 0 || wire === 2 ? varint(buf, tag[1]) : [0n, tag[1]];
    const length = number && { 0: 0, 1: 8, 2: Number(number[0]), 5: 4 }[wire];
    if (length === undefined || length === null) break;
    pos = number[1] + length;
    out.push([field, wire, wire === 0 ? number[0] : buf.subarray(number[1], pos)]);
  }
  return out;
}
const last = (found, field) => found.filter(([f, w]) => f === field && w === 2).pop()?.[2];

if (!newest.length) console.log('No chats of Antigravity found on this computer.');
newest.forEach(({ db }, number) => {
  let base;
  try {
    base = new DatabaseSync(db, { readOnly: true });
    console.log('== chat', number + 1, 'requests', base.prepare('SELECT count(*) AS n FROM gen_metadata').get().n);
    for (const row of base.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx DESC LIMIT 15').all()) {
      const chat = fields(last(fields(Buffer.from(row.data)), 1)), usage = last(chat, 4);
      const model = [19, 21, 22].map((field) => last(chat, field)?.toString() || '').find((name) => /^[\w .()-]{1,80}$/.test(name));
      console.log(row.idx, model || '-', usage
        ? JSON.stringify(Object.fromEntries(fields(usage).filter(([, wire]) => wire === 0).map(([f, , value]) => [f, String(value)])))
        : 'no usage');
    }
  } catch (error) {
    console.log('chat', number + 1, 'could not be read:', error.code || error.name);
  } finally {
    try { base?.close(); } catch {}
  }
});
