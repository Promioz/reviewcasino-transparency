#!/usr/bin/env node
// Standalone chain verifier for the ReviewCasino transparency mirror.
// Zero dependencies — Node 18+ only. Anyone can run this against the files in
// THIS repository; no access to ReviewCasino's code or database is required.
//
//   node verify.mjs                 # verifies journal.jsonl (+ head.json, + the daily heads/ files if present)
//   node verify.mjs journal.jsonl
//
// The chain rule:
//   rowHash == sha256( canonicalJson(core) + prevHash )
// where canonicalJson serializes exactly these keys in exactly this order:
//   seq, entityType, entityId, field, oldValue, newValue, actorRole, reason, createdAt
// and the first row's prevHash is sha256("rc-genesis-2026").
//
// Daily stamps (BUG-3121): ots/<day>-head.json.ots proves the head.json of ITS day, which is kept as
// heads/<day>-head.json (head.json itself is overwritten every day, so it fits only the newest stamp).
// This script checks that each heads file is the very file its stamp was made for (a .ots file starts with
// the sha256 of what it covers) and that it agrees with the journal row of its seq, so a rewritten journal
// cannot hide behind untouched heads/ and ots/ files. It does NOT check Bitcoin: the `ots` client does that.
// A file that matches only after CRLF -> LF (a Windows clone with core.autocrlf=true) is accepted and said so;
// the mirror's .gitattributes keeps the bytes exact so that normally does not happen.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";

const sha256 = (s) => createHash("sha256").update(s, typeof s === "string" ? "utf8" : undefined).digest("hex");
const GENESIS = sha256("rc-genesis-2026");

const file = process.argv[2] ?? "journal.jsonl";
const lines = readFileSync(file, "utf8")
  .split("\n")
  .filter((l) => l.trim() !== "");

let prev = GENESIS;
let count = 0;
const rowHashBySeq = new Map();
for (const line of lines) {
  let e;
  try {
    e = JSON.parse(line);
  } catch {
    console.error(`❌ line ${count + 1}: not valid JSON`);
    process.exit(1);
  }
  const canonical = JSON.stringify({
    seq: e.seq,
    entityType: e.entityType,
    entityId: e.entityId,
    field: e.field,
    oldValue: e.oldValue ?? null,
    newValue: e.newValue ?? null,
    actorRole: e.actorRole,
    reason: e.reason ?? null,
    createdAt: e.createdAt,
  });
  if (e.prevHash !== prev) {
    console.error(`❌ chain BROKEN at seq ${e.seq}: prevHash mismatch (history edited or a row deleted before it)`);
    process.exit(1);
  }
  const expected = sha256(canonical + prev);
  if (e.rowHash !== expected) {
    console.error(`❌ chain BROKEN at seq ${e.seq}: rowHash mismatch (this row's content was altered)`);
    process.exit(1);
  }
  prev = e.rowHash;
  rowHashBySeq.set(e.seq, e.rowHash);
  count++;
}

/**
 * The sha256 an .ots file was made for, and whether it carries a Bitcoin attestation (a hint: `ots verify` is the proof).
 * The whole file is read, to its last byte: a stamp that is empty, cut short, has bytes left over, or holds an operation
 * or an attestation this script does not know is null (damaged), never "pending". After the digest comes a tree: a node is
 * a list of items, each but the last after 0xff; an item is an attestation (0x00, 8-byte tag, length, payload) or an
 * operation (tag; append and prepend also have a length and bytes) followed by its own node.
 */
function readStamp(path) {
  const b = readFileSync(path);
  // magic (31 bytes) + version (1) + sha256 op (1), then the 32-byte digest
  const magic = "004f70656e54696d657374616d7073000050726f6f6600bf89e2e884e89294";
  if (b.length < 65 || b.subarray(0, 31).toString("hex") !== magic || b[31] !== 1 || b[32] !== 0x08) return null;
  const BITCOIN = "0588960d73d71901";
  const PENDING = "83dfe30d2ef90c8e";
  let hasBitcoin = false;
  let pos = 65;
  const take = (n) => {
    if (pos + n > b.length) throw new Error("cut short");
    pos += n;
    return b.subarray(pos - n, pos);
  };
  const number = () => {
    let value = 0;
    for (let shift = 0; shift <= 49; shift += 7) {
      const x = take(1)[0];
      value += (x & 0x7f) * 2 ** shift;
      if (!(x & 0x80)) return value;
    }
    throw new Error("number too long");
  };
  const item = (tag, depth) => {
    if (tag === 0x00) {
      const kind = take(8).toString("hex");
      const end = number() + pos;
      if (kind === BITCOIN) {
        number(); // the block height, and nothing after it
        if (pos !== end) throw new Error("bad Bitcoin attestation");
        hasBitcoin = true;
      } else if (kind === PENDING) take(end - pos);
      else throw new Error("unknown attestation");
      return;
    }
    if (tag === 0xf0 || tag === 0xf1) take(number()); // append, prepend
    else if (![0x02, 0x03, 0x08, 0x67, 0xf2, 0xf3].includes(tag)) throw new Error("unknown operation");
    node(depth + 1);
  };
  const node = (depth) => {
    if (depth > 256) throw new Error("too deep");
    let tag = take(1)[0];
    while (tag === 0xff) {
      item(take(1)[0], depth);
      tag = take(1)[0];
    }
    item(tag, depth);
  };
  try {
    node(0);
  } catch {
    return null;
  }
  return pos === b.length ? { digest: b.subarray(33, 65).toString("hex"), hasBitcoin } : null;
}

/** The heads file's own claims: made on the day in its name, and the journal row with its seq carries its rowHash. */
function journalDisagreement(headsFile, bytes, day) {
  let h;
  try {
    h = JSON.parse(bytes.toString("utf8"));
  } catch {
    return `${headsFile} is not valid JSON`;
  }
  // The job names the file by exportedAt (UTC). Another day's pair under this name would hide a missing day.
  if (typeof h.exportedAt === "string" && h.exportedAt.slice(0, 10) !== day) {
    return `${headsFile} was made at ${h.exportedAt}, not on the day in its name`;
  }
  if (!Number.isInteger(h.seq) || typeof h.rowHash !== "string") return `${headsFile} has no seq / rowHash`;
  if (h.seq === 0) {
    return h.rowHash === GENESIS ? null : `${headsFile} says the journal was empty (seq 0) but its rowHash is not the genesis hash`;
  }
  const row = rowHashBySeq.get(h.seq);
  if (row === undefined) return `${headsFile} names journal seq ${h.seq}, which the journal does not have`;
  if (row !== h.rowHash) return `${headsFile} says journal seq ${h.seq} had rowHash ${h.rowHash}, but the journal's row at seq ${h.seq} has ${row}`;
  return null;
}

/** Each ots/<day>-head.json.ots against heads/<day>-head.json and the journal. Returns false on an error. */
function checkDailyStamps() {
  const days = existsSync("ots")
    ? readdirSync("ots")
        .map((n) => /^(\d{4}-\d{2}-\d{2})-head\.json\.ots$/.exec(n)?.[1])
        .filter(Boolean)
        .sort()
    : [];
  if (days.length === 0) {
    if (existsSync("head.json")) {
      // The job always publishes head.json together with its stamp, so this is a removed or emptied ots/ folder.
      console.error("❌ NOT CHECKED: there are no daily stamps (ots/ is missing or empty) but head.json exists — the journal is not tied to any stamp");
      return false;
    }
    if (existsSync("heads") && readdirSync("heads").length > 0) {
      // heads/ is only meaningful next to its stamps and head.json; with both gone it is a leftover, tied to nothing.
      console.error("❌ NOT CHECKED: heads/ has files but there are no daily stamps (ots/) and no head.json — the heads files are tied to nothing");
      return false;
    }
    console.log("   Chain only: no head.json and no daily stamps here, so the journal is not tied to any stamp (only its internal consistency was checked).");
    return true;
  }
  if (!existsSync("head.json")) {
    console.error("❌ NOT CHECKED: daily stamps exist but head.json is missing — the newest stamp cannot be tied to the current head");
    return false;
  }
  let matched = 0;
  let ok = true;
  // A heads file whose stamp is gone is damage (a stamp was deleted), never a day "we could not restore".
  const stamped = new Set(days);
  const orphans = existsSync("heads")
    ? readdirSync("heads")
        .map((n) => /^(\d{4}-\d{2}-\d{2})-head\.json$/.exec(n)?.[1])
        .filter((d) => d && !stamped.has(d))
        .sort()
    : [];
  for (const d of orphans) {
    console.error(`❌ heads/${d}-head.json has no matching stamp ots/${d}-head.json.ots (the stamp was removed)`);
    ok = false;
  }
  const unchecked = [];
  const crlf = [];
  const unconfirmed = []; // older stamps without a Bitcoin attestation
  let newestChecked = null; // newest day whose stamp carries a Bitcoin attestation AND whose heads file matches
  let newestStampHasBitcoin = null; // of the newest stamp itself
  let newestDigest = null;
  let newestHeadsOk = false; // the newest stamp has a heads file that matches it and the journal
  let newestReported = false; // an error line for the newest day was already printed
  for (const day of days) {
    const stamp = readStamp(`ots/${day}-head.json.ots`);
    const headsFile = `heads/${day}-head.json`;
    if (!stamp) {
      // A stamp that cannot be read is not "a day we could not restore": it is damage (or an emptied file). Never a pass.
      console.error(`❌ ots/${day}-head.json.ots is not readable as an OpenTimestamps file (empty, cut short or damaged)`);
      ok = false;
      continue;
    }
    const isNewest = day === days[days.length - 1];
    if (isNewest) {
      newestStampHasBitcoin = stamp.hasBitcoin;
      newestDigest = stamp.digest;
    } else if (!stamp.hasBitcoin) unconfirmed.push(day);
    if (!existsSync(headsFile)) {
      unchecked.push(`${day} (no heads file)`);
      continue;
    }
    let bytes = readFileSync(headsFile);
    if (sha256(bytes) !== stamp.digest) {
      const lf = Buffer.from(bytes.toString("latin1").replace(/\r\n/g, "\n"), "latin1");
      if (sha256(lf) !== stamp.digest) {
        console.error(`❌ ${headsFile} does not match its stamp ots/${day}-head.json.ots (the stamp was made for different bytes)`);
        ok = false;
        if (isNewest) newestReported = true;
        continue;
      }
      crlf.push(day);
      bytes = lf;
    }
    const bad = journalDisagreement(headsFile, bytes, day);
    if (bad) {
      console.error(`❌ ${bad} (day ${day}) — the stamped head does not fit the journal or its day`);
      ok = false;
      if (isNewest) newestReported = true;
      continue;
    }
    matched++;
    if (isNewest) newestHeadsOk = true;
    if (stamp.hasBitcoin) newestChecked = day;
  }
  const newestDay = days[days.length - 1];
  // Rule (a): the newest stamp is the one a reader can tie to the live journal, so it must have a matching heads file.
  // Older heads say seq 0 or an old seq and agree with many journals; "some day matched" ties nothing.
  if (newestDigest !== null && !newestHeadsOk && !newestReported) {
    console.error(`❌ NOT CHECKED: the newest stamp (${newestDay}) has no heads file that matches it and the journal — the journal is not tied to the newest stamp`);
    ok = false;
  }
  // Rule (b): the newest stamp must be the stamp of the current head.json (CRLF to LF forgiven, as for heads files).
  if (newestDigest !== null) {
    const hb = readFileSync("head.json");
    const lf = Buffer.from(hb.toString("latin1").replace(/\r\n/g, "\n"), "latin1");
    if (sha256(hb) !== newestDigest && sha256(lf) !== newestDigest) {
      console.error(`❌ NOT CHECKED: head.json is not the file the newest stamp (${newestDay}) was made for — the current head is not stamped`);
      ok = false;
    }
  }
  if (matched === 0) {
    console.error(`❌ NOT CHECKED: none of the ${days.length} daily stamp(s) could be matched to a heads file and the journal — the journal is not tied to any stamp`);
    return false;
  }
  console.log(`   ${days.length} daily stamp(s); ${matched} match their heads file and the journal.`);
  for (const u of unchecked) console.log(`   ⚠ ${u}: not checked here`);
  if (crlf.length) {
    console.log(`   ⚠ ${crlf.length} heads file(s) match their stamp only after converting CRLF line endings to LF (your git converted them; first: ${crlf[0]}).`);
    console.log(`     Re-clone with \`git -c core.autocrlf=false clone ...\` to get the exact bytes. Do not hand converted files to \`ots\`.`);
  }
  if (unconfirmed.length) {
    console.log(`   ⚠ ${unconfirmed.length} older stamp(s) carry no Bitcoin attestation, so they prove no date yet: ${unconfirmed.join(", ")}.`);
  }
  if (newestStampHasBitcoin === false) {
    console.log(`   The newest stamp (${newestDay}) did not carry a Bitcoin attestation yet when this was run (pending); that is normal for about a day.`);
  }
  if (newestChecked) {
    console.log(`   Newest stamp with a Bitcoin attestation and a matching heads file: ${newestChecked}. This script does not check Bitcoin itself.`);
    console.log(`   To check it with the OpenTimestamps client (pip install opentimestamps-client), without a Bitcoin node:`);
    console.log(`     ots --no-bitcoin verify ots/${newestChecked}-head.json.ots -f heads/${newestChecked}-head.json`);
    console.log(`   It prints one or more Bitcoin blocks, each with a merkle root; compare them with a block explorer: one that matches is enough.`);
    console.log(`   Without a node it logs "Not checking Bitcoin attestation" and exits with code 1 even for a good stamp; that is expected.`);
    console.log(`   With a local Bitcoin Core node the client can check Bitcoin itself:`);
    console.log(`     ots verify ots/${newestChecked}-head.json.ots -f heads/${newestChecked}-head.json`);
    console.log(`   A pass shows the file existed by the time of that Bitcoin block, nothing more.`);
  }
  // Last line: what this run did NOT cover. A day listed as not checked is not covered by anything above.
  const missing = days.length - matched;
  console.log(missing === 0 ? `   All ${days.length} day(s) checked against the journal.` : `   ${missing} of ${days.length} day(s) NOT checked against the journal (not covered by this check).`);
  return ok;
}

if (existsSync("head.json")) {
  const head = JSON.parse(readFileSync("head.json", "utf8"));
  if (head.count !== count) {
    console.error(`❌ head.json says count=${head.count}, journal has ${count}`);
    process.exit(1);
  }
  if (head.rowHash !== prev) {
    console.error(`❌ head.json rowHash does not match the journal's actual head`);
    process.exit(1);
  }
  console.log(`✅ chain verifies — ${count} event(s); head seq=${head.seq} rowHash=${prev}`);
  console.log(`   head.json matches the journal.`);
  if (!checkDailyStamps()) process.exit(1);
} else {
  console.log(`✅ chain verifies — ${count} event(s); head rowHash=${prev}`);
  if (!checkDailyStamps()) process.exit(1);
}
