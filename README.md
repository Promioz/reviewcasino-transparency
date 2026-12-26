# ReviewCasino — Score Journal Transparency Mirror

This repository is the **public, independently verifiable mirror** of
ReviewCasino's score-change journal (`score_events`). Every change to an
algorithmic or editorial score on [reviewcasino.com](https://www.reviewcasino.com)
is recorded in a hash-chained journal; this mirror republishes it daily,
anchored to Bitcoin via [OpenTimestamps](https://opentimestamps.org/).

**Why:** a review site's scores are only trustworthy if their history cannot be
silently rewritten. This mirror makes any rewrite detectable by anyone.

## Files

| File | What |
|---|---|
| `journal.jsonl` | Full journal export — one JSON event per line, ascending `seq`, each row carries `prevHash`/`rowHash` |
| `head.json` | Chain head snapshot of the latest run: `{seq, rowHash, count, genesis, exportedAt}`. It is overwritten every day |
| `heads/<date>-head.json` | That day's `head.json`, kept exactly as it was stamped |
| `ots/<date>-head.json.ots` | Daily OpenTimestamps proof of `heads/<date>-head.json` |
| `verify.mjs` | Standalone verifier — zero dependencies, everything it needs is in this repo |
| `.gitattributes` | Keeps `heads/*`, `head.json`, `ots/*` and `journal.jsonl` byte-exact in your clone (the stamps commit to exact bytes) |

## How to check it yourself

No access to our code or database is needed. Do the steps in order.

1. Get the repository.

```bash
git clone https://github.com/Promioz/reviewcasino-transparency
cd reviewcasino-transparency
```

2. Run the verifier. It has no dependencies; read it before you run it.

```bash
node verify.mjs
```

It checks that the chain is internally consistent (no row edited or deleted since export):
each row must satisfy `rowHash == sha256(canonicalJson(core) + prevHash)`, where `prevHash`
equals the previous row's `rowHash` and the first row chains from `sha256("rc-genesis-2026")`.
Canonical JSON key order: `seq, entityType, entityId, field, oldValue, newValue, actorRole, reason, createdAt`.
It also prints the newest day whose stamp already carries a Bitcoin attestation. Use the day that `verify.mjs` prints as `<date>` below.

3. Install the OpenTimestamps client.

```bash
pip install opentimestamps-client
```

4. Check the stamp without a Bitcoin node (this is what most readers can run).

```bash
ots --no-bitcoin verify ots/<date>-head.json.ots -f heads/<date>-head.json
```

It logs "Not checking Bitcoin attestation" and prints the Bitcoin block numbers and merkle roots
the stamp points to. Without a node, exit code 1 is expected, even for a good stamp.

5. Or, if you run a local Bitcoin Core node, let the client check Bitcoin itself.

```bash
ots verify ots/<date>-head.json.ots -f heads/<date>-head.json
```

6. Compare. A stamp can list several Bitcoin blocks; compare them with any block explorer:
one that matches is enough.
A pass shows the file existed by the time of that Bitcoin block, nothing more. A FAILED check looks like "File does not match original!" (the file is not the one
that was stamped), or no block number is printed at all. Do not check an older stamp against
`head.json`: that file is overwritten daily and only fits the newest stamp. Always use the
`heads/` file of the same day.

7. Compare the chain head with the live site. The chain head shown on
<https://www.reviewcasino.com/how-we-rank#score-journal> must equal `head.json`'s `rowHash`;
the site shows only the first characters of the `rowHash`, so compare those.

## What `verify.mjs` checks about the stamps

`verify.mjs` also checks that each `heads/<date>-head.json` is the file its stamp was
made for and that it agrees with the journal row it names. Only the newest stamp is strictly
required to pass in full, and a failure of either rule exits with an error:
the newest stamp must have a heads file that matches it and the journal, and
the newest stamp must be the stamp of the current `head.json`
(older heads files from before the first journal row say seq 0 and agree with any journal, so
"some day matched" would tie nothing). Any older day may lack a heads file: that is a warning,
and the last line counts those days as not checked; a day listed as not checked is not covered
by this check. A heads file without its stamp is an error. A stamp of any day that is empty, cut short or
otherwise unreadable is an error, and so is a heads file made on another day than the one in its
name. An older stamp without a Bitcoin attestation is a warning that names the day. An older day
whose stamp and heads file are both deleted is not reported at all. A folder with only `journal.jsonl` and nothing
else is reported as a chain check only: the chain is consistent, nothing ties it to a stamp.

What stays open: an owner who rewrites the journal, makes a fresh stamp today and removes older
stamps or heads files passes these rules. Signs of it: days listed as NOT checked, gaps in days
between stamps, and differences from a clone somebody saved earlier. The owner can rewrite this
repository's git history too, so an earlier clone is the stronger witness.

A clone with `core.autocrlf=true` (Windows) can change line endings; the repository's `.gitattributes`
prevents that, and `verify.mjs` says so if it still happens.

## Honesty notes

- The journal covers score changes **from 2026-08-02** (the day the chain went
  live). It starts empty by design — no retroactively fabricated history.
- Rows contain **zero personal data**: `actorRole` is a role string
  (`editorial` / `system` / `migration`), never a user identity.
- A missing daily anchor means that day's run failed (calendars down, CI issue)
  — the previous anchor still bounds the history. We do not backfill anchors.
- Before the `heads/` folder was added, `head.json` was overwritten daily and the earlier days'
  files were not kept. The files in `heads/` for those days were restored from this repository's git
  history, each one only where its SHA-256 equals the hash its `.ots` file commits to
  (never matched by date). A day with no matching file is simply absent from `heads/`,
  and `node verify.mjs` lists it as not checked.
- Everything in this repository except this README and `verify.mjs` is written
  by the daily anchor job; those two files are synced from the main codebase by
  the same job.
