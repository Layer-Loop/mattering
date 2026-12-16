# Protocol note

**Version:** envelope formats 1 and 2. **Status:** implemented, except where a paragraph says "not built".

This note is meant to be enough to write a second implementation, and enough for a reviewer to find what is wrong.

## 1. Parties

| Party | Does | Trusted for |
| --- | --- | --- |
| **Sealer** | Creates an envelope | Nothing. Knows the payload and may reveal it |
| **Beacon** (drand quicknet) | Emits one BLS signature per round | Not emitting early (secrecy) and emitting at all (opening) |
| **Verifier / opener** | Checks and opens envelopes | Nothing. Anyone can be one |
| **Witness** | Records submissions in a log and closes policies | Not refusing submissions. With cosigners, nothing else |
| **Cosigner** | A transparency-log witness, such as one on the public witness network: cosigns the log, dated, and never cosigns a fork of it | Not colluding with the witness, and dating honestly. A policy says how many must cosign |

There is no party that holds plaintext or keys on anyone's behalf.

## 2. Encodings

- **Canonical JSON** is RFC 8785, restricted: values are strings, booleans, integers within ±(2^53 − 1), arrays and objects. No null, no fractions, no ill-formed Unicode. Anything else is rejected before hashing.
- **Labelled hash:** `H(label, data) = SHA-256(label ‖ 0x00 ‖ data)`, with `label` in UTF-8. Every hash in the protocol uses a distinct label.
- **Hex** is lowercase.

## 3. The envelope

```json
{
  "format": "mattering.envelope/1",
  "beacon": {
    "chainHash": "52db9ba7…e971",
    "publicKey": "83cf0f28…e45a",
    "scheme": "bls-unchained-g1-rfc9380",
    "genesisTime": 1692803367,
    "period": 3
  },
  "round": 34213670,
  "context": { "purpose": "demo" },
  "ciphertext": "-----BEGIN AGE ENCRYPTED FILE-----\n…\n-----END AGE ENCRYPTED FILE-----\n"
}
```

| Field | Meaning |
| --- | --- |
| `format` | Exactly `mattering.envelope/1` |
| `beacon` | The drand chain the seal is locked to. All five fields are required. Only the scheme shown is supported |
| `round` | The round whose signature opens the seal |
| `context` | Public metadata chosen by the caller, as a canonical JSON object. Not secret |
| `ciphertext` | An armored [age](https://age-encryption.org/v1) file with exactly one `tlock` stanza, as produced by drand's tlock tools |

No other fields are allowed. The **header** is the envelope without `ciphertext`.

**Armor** must be in one layout: the begin line, standard padded base64 in 64-character lines, the end line, each ended by a single `\n`. A reader decodes, re-encodes and requires the text to be identical. The `ciphertext` string can be given unchanged to drand's own `tle` tool.

**Identifiers**

- `headerHash = H("mattering/envelope-header/v1", canonical(header))`
- `envelopeId = H("mattering/envelope/v1", canonical(envelope))`, written as hex

## 4. Sealing

1. Build the header.
2. Build the frame: `"MTRG" ‖ 0x01 ‖ headerHash ‖ payload`.
3. Encrypt the frame with tlock to `round` under `beacon.publicKey`.
4. Re-armor the result into the canonical layout.

The frame exists because the tlock/age format has no input for associated data. Putting `headerHash` inside the ciphertext binds the round, beacon and context to the payload: an envelope whose header was changed still decrypts, but the frame check fails.

Sealing is local. It needs the beacon's public parameters and nothing else.

## 5. Verifying and opening

**While sealed** (`verifyEnvelope`), with a policy listing the beacons the verifier accepts:

1. The envelope is well-formed (section 3).
2. `beacon` equals an accepted beacon in all five fields.
3. The `tlock` stanza in the age header names the same round and chain hash as the header.
4. Optionally, `round` and `context` equal values the verifier expects.

This shows the envelope is addressed correctly. It does not show that it will open or what it holds. A sealer can submit a well-formed envelope containing garbage, and that is only discovered at opening.

Step 2 matters. A sealer could name a beacon whose key they hold and open the seal whenever they like. The verifier must choose the clock.

**Opening** (`open`) takes the envelope and a **release**: `{ round, signature }`, the beacon's signature for the round.

1. Run the sealed checks.
2. `release.round` equals `envelope.round`.
3. `release.signature` is a valid BLS signature on `SHA-256(round as 8 bytes, big-endian)` under `beacon.publicKey`, with domain separation tag `BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_`.
4. tlock decryption succeeds.
5. The result starts with `"MTRG" ‖ 0x01 ‖ headerHash`. The rest is the payload.

Each step fails with its own error code. The signature is public once emitted and can come from any source.

**Verifying an opening** (`verifyOpen`) repeats the opening and compares the result with a claimed payload.

### Version 2: sealed to recipients

A version 2 envelope opens at its round **and** only to named recipients. It is the version 1 envelope with `format` set to `mattering.envelope/2` and one more header field:

| Field | Meaning |
| --- | --- |
| `recipients` | 1 to 16 [age](https://age-encryption.org/v1) X25519 recipients (`age1…`), sorted and distinct, so a set of recipients has one spelling |

**Sealing** (`sealTo`, in `@mattering/core/recipients`): encrypt the payload with age to the recipients, then seal the resulting age file exactly as in section 4, with the version 2 header. The recipients are part of the header, so the frame binds them to the age file inside: an envelope readdressed to someone else fails the frame check. Mattering adds no cryptography of its own here: the inner file is standard age, written by the age project's own JavaScript library, and any age implementation opens it with a recipient's identity.

**Opening** has stages:

1. `unlock`: anyone, once the round has come, removes the time lock as in section 5 and gets the age file. It must hold one `X25519` key stanza per named recipient and no other stanza. Which stanza is whose cannot be checked: a stanza does not name its key.
2. `openAs`: a recipient decrypts the age file with their identity (`AGE-SECRET-KEY-1…`).
3. `fileKeyOf` and `verifyDisclosure`: a recipient can hand over the age **file key**, 16 bytes. With it anyone can decrypt this one envelope and check that it opens to a claimed payload, without the recipient's identity.

What this rests on: age wraps one random file key per recipient and authenticates the whole header, every recipient's stanza included, with a MAC keyed by the file key. So a single age file has one file key that verifies, and every recipient who can open it reads the same payload. A dishonest sealer can still name a recipient and give them a stanza that does not open: that recipient learns it only at the round, and cannot prove it to others without revealing their identity.

A version 2 envelope is not publicly verifiable after the round: outsiders see that it existed, when a log recorded it and that it was not changed, but not what it held. Auctions and statements therefore stay on version 1, whose results anyone can recompute.

## 6. Submissions and the witness log

Sealing proves nothing about when. A deadline needs someone to say "I saw this before then", and that someone is the **witness**: a party that keeps an append-only log of submissions. Mattering intends to run a public witness; the formats are open and anyone can run another.

All signatures are Ed25519 over `H(label, canonical(object without its signature field))`.

**Submission**, signed by the submitter (label `mattering/submission/v1`):

```text
{ format: "mattering.submission/1", policyHash, envelopeId, submitter, commitment?, signature }
```

`submitter` is an Ed25519 public key. What that key stands for is outside Mattering. `commitment` is present for auction bids and absent otherwise.

**Log.** A Merkle tree as in RFC 6962 section 2.1 (Certificate Transparency), over SHA-256. A leaf is the canonical JSON of an entry: a submission, or a close entry (below). Entries are in arrival order. The implementation is checked against the Certificate Transparency reference vectors. The log has an **origin**, its name in the C2SP formats public witnesses use, such as `example.com/log`; policies name it.

**Close entry**, written into the log by the witness when it closes a policy:

```text
{ format: "mattering.close/1", policyHash, observed: { round, signature } }
```

The first close entry for a policy fixes which entries count: those before it. Because it is in the log, the cosignatures that date the log (below) also date the closing.

**One log, many policies.** A log is meant to run for a long time and carry many policies, so that public witnesses can be configured with it once. Each policy names `logFrom`: the log's size when the policy was made. The witness refuses a policy whose `logFrom` is beyond the end of its log, so all of a policy's entries come after it. The evidence for a policy carries only the entries from `logFrom` up to its closing checkpoint, plus the **prefix**: the roots of the perfect subtrees that cover the first `logFrom` entries, largest first, one per set bit of `logFrom`. The verifier rebuilds the closing root from the prefix and the entries, so the evidence stays the size of one auction however long the log has run.

Leaving out the entries before `logFrom` loses nothing. No submission under the policy can be there, because the policy did not exist yet, and the rule that the first close entry decides only needs the entries from `logFrom` on: a close entry before `logFrom` cannot be the end of any closing checkpoint a verifier accepts, and every close entry after it is in the evidence. The service also refuses a `logFrom` more than 10,000 entries behind its log, which bounds the evidence; that is the service's choice, not part of the protocol.

**Receipt**, returned to the submitter (label `mattering/receipt/v1`):

```text
{ format: "mattering.receipt/1", witness, index, size, root, proof, signature }
```

It states that the submission is entry `index` of a tree with `size` entries and root `root`, with an RFC 6962 audit path. A receipt is a promise. If a log published later does not have that entry at that index under that root, the receipt proves the witness misbehaved.

**Checkpoint** (label `mattering/checkpoint/v1`):

```text
{ format: "mattering.checkpoint/1", witness, size, root, observed: { round, signature }, closes?, signature }
```

`observed` is a beacon round signature the witness had seen, which proves the checkpoint was made after that round. `closes`, when present, is a policy hash and marks the closing checkpoint for that policy.

**Deadline.** A policy names a **close round** and a later **release round**. Once the witness has seen the close round's signature it appends the policy's close entry and issues the closing checkpoint for the policy, ending with that entry and with `observed` set to that signature, and refuses further submissions under the policy. A submission is on time if it comes before the close entry. The verifier requires `observed.round` to equal the close round, so a witness cannot close early; requires the closing checkpoint to end with this policy's close entry; and requires no earlier close entry for the policy in the log.

The witness treats a policy as closed from whichever comes first: it has seen the close round, or the close round is due by the witness's own clock and the beacon's published schedule. The second rule is needed because relays can serve a "latest" round that is behind the real beacon; a witness relying on the relay alone accepted a late submission when first run against live drand. A bidder's own clock and any timestamp a bidder supplies play no part. A verifier cannot check when an entry arrived: that the witness applied this rule is part of trusting the witness.

What this gives, and what it does not:

| Property | Holds? |
| --- | --- |
| The witness did not close before the close round | Yes. The closing checkpoint must cite that round's signature |
| A receipted submission cannot be silently dropped | Yes, detectable with the receipt |
| The log given to a verifier is the one the witness signed | Yes. The verifier recomputes the root |
| The witness cannot show two different logs | Detectable when two checkpoints of the same size are compared |
| The witness cannot refuse a submission | **No.** Refusal leaves no evidence |
| The witness cannot rewrite the log after the release round, when it can read every entry | Yes, if the policy requires cosigners, fewer than the threshold collude with it, and their clocks are honest. With no cosigners: **no** |
| The witness cannot move the closing after the release round | Yes, under the same conditions. The first close entry decides, and it was cosigned before the release |
| The witness cannot add a submission between the close round and its close entry | **No.** It cannot read the other entries at that point, so the entry is blind, but it is late |
| The witness cannot reorder entries before signing | **No.** Order does not affect the outcome (section 7) |

**Cosignatures.** These use the formats of the public witness network, unchanged, so that a public witness can serve as a cosigner without knowing anything about Mattering:

- [C2SP signed-note](https://c2sp.org/signed-note): text signed by named Ed25519 keys, with keys published as `<name>+<key id>+<key>`.
- [C2SP tlog-checkpoint](https://c2sp.org/tlog-checkpoint): the log's origin, size and root as a signed note. The witness signs it with its own key under the origin's name.
- [C2SP tlog-witness](https://c2sp.org/tlog-witness): a log submits a checkpoint with an RFC 6962 consistency proof from the last checkpoint that cosigner signed, to `POST <prefix>/add-checkpoint`. The cosigner refuses anything that is not consistent with what it has already cosigned.
- [C2SP tlog-cosignature](https://c2sp.org/tlog-cosignature): an Ed25519 cosignature (type 0x04) over `cosignature/v1`, a `time` line and the checkpoint. It says that, as of that time, this was the largest tree the cosigner had seen for the log and that it is consistent with everything earlier.

The implementation matches the Go reference implementation's published signed-note vectors byte for byte. ML-DSA-44 cosignatures (type 0x06), which the specification recommends for new witnesses, are not supported yet; they are ignored like any unknown key's.

A policy names the log's `origin`, a list of cosigners as verifier keys, and a threshold, which must be more than half of the cosigners. The evidence for a policy carries a **witnessed checkpoint**:

```text
{ checkpoint: <C2SP checkpoint with cosignature lines>, proof: [ base64 hash, ... ] }
```

`proof` is the RFC 6962 consistency proof from the closing checkpoint to `checkpoint`. A verifier counts a cosigner if the checkpoint is for the policy's origin, the log it describes extends the closing checkpoint, and the cosigner's cosignature is valid and dated before the release round's scheduled time. It requires the threshold from distinct named cosigners.

Why this matters: after the release round the witness can read every bid. Without cosigners it could then build a different log with a winning entry of its own and sign a closing checkpoint for it. With cosigners, the log up to and including the close entry was cosigned before anything could be read. A rewritten log is a fork, which an honest cosigner never cosigns. A log extended after the release, with a later bid and a second close entry, can be cosigned, but the cosignature is dated after the release, and the first close entry still decides.

The threshold must be a majority because a witness could otherwise show one version of its log to some cosigners and another to the rest, and collect a full set of cosignatures for each.

That a cosignature was made before the release rests on the cosigner's clock and honesty, not on cryptography. The time is the cosigner's own statement.

Not built: anchoring checkpoints to a public ledger, which would replace trust in cosigners with trust in that ledger.

## 7. Sealed bids

**Policy**, immutable, identified by `policyHash = H("mattering/auction-policy/v1", canonical(policy))`:

```text
{ format: "mattering.auction-policy/3", auctionId, beacon, closeRound, releaseRound, witness, origin, logFrom,
  cosigners, cosignerThreshold, minBid, maxBid, rule: "highest-bid", tieBreak: "release-round-signature" }
```

**Bid**, the payload sealed to `releaseRound`, as canonical JSON:

```text
{ format: "mattering.bid/1", policyHash, bidder, amount, blinding }
```

The envelope's `context` is `{ kind: "mattering.bid/1", policyHash, bidder }`. The submission carries a Pedersen commitment `C = amount·B + blinding·B'` on Ristretto255, where `B` is the basepoint and `B'` is the hash-to-group of SHA3-512 of `B`'s encoding. These are the default generators of the dalek `bulletproofs` library.

**While sealed**, anyone can check that a submission is signed, names this policy, and names an envelope that is well-formed, locked to the release round on the policy's beacon, and carries the expected context. Nothing about the amount can be checked.

**After release**, the verifier takes the policy, the log from `logFrom` and its prefix, the closing checkpoint, the envelopes and the release round's signature, and:

1. Checks the evidence: policy well-formed, beacon accepted by the verifier, closing checkpoint signed by the policy's witness and citing the close round, enough valid cosignatures, the root rebuilt from the prefix and the entries equal to the checkpoint's, the checkpoint ending with the policy's first close entry, release signature valid.
2. Takes the submissions before the close entry that name this policy, in order. Only a submitter's first entry counts.
3. For each, opens the envelope and requires: the payload is a canonical bid; `policyHash` and `bidder` inside the bid equal the policy's hash and the submission's `submitter`; `C` opens to `amount` and `blinding`; `minBid ≤ amount ≤ maxBid`.
4. A bid failing any check is **invalid**, with the reason, and attributable to its submitter's key. A bid whose envelope was not supplied is **unresolved**, and the auction then has no result.
5. The winner is the highest valid amount. Among equal amounts, the lowest `H("mattering/tie-break/v1", releaseSignature ‖ envelopeId)` wins.

The `bidder` inside the seal is what stops copying. Anyone can submit someone else's envelope under their own key, but it will be invalid, because the envelope names its real bidder. For the same reason entries are not de-duplicated by envelope: doing so would let a copier who reached the log first void the genuine bid.

Arrival order does not affect who wins. The tie-break depends on a value nobody knew at submission time, though a colluding drand threshold would know it.

**What the commitment is for.** In this auction, nothing that the opened bid does not already give: every bid is opened, so the amount and the range are checked in the clear. It is included so that a later version can keep losing bids sealed and prove facts about them. The link between commitment and ciphertext is checked **after** opening only. Before opening, a submission can carry a commitment to one amount beside a ciphertext holding another, and nobody can tell; the tests demonstrate this. Closing that gap needs a proof this design does not have. See research question 9.

### 7.1 Version 4: lowest bid, reserve, bids sealed to recipients

For buying, funding and procurement, policy version 4 adds four fields. Its hash uses the same label; version 3 policies verify exactly as above.

```text
{ format: "mattering.auction-policy/4", auctionId, unit, beacon, closeRound, releaseRound, witness, origin, logFrom,
  cosigners, cosignerThreshold, minBid, maxBid, rule, reserve?, recipients, tieBreak: "release-round-signature" }
```

- `unit` names what the amounts count, such as `GBP` or `bps`. It is not interpreted.
- `rule` is `"highest-bid"` or `"lowest-bid"`. With `"lowest-bid"`, step 5 takes the lowest valid amount; the tie-break is unchanged.
- `reserve`, if present, is public and within `[minBid, maxBid]`. If the best valid amount does not reach it (at least it for `"highest-bid"`, at most it for `"lowest-bid"`), there is no winner, and the result says the reserve was not met.
- `recipients` is a sorted list of age X25519 recipients, usually the organiser's, or empty. If it is not empty, every bid must be a version 2 envelope sealed to exactly those recipients; a bid sealed otherwise is **invalid**. Only a recipient, or someone it gives the bid's file key to, can open it. To anyone else every bid is **unresolved**, though the evidence itself checks out, so outsiders learn who bid on time and nothing about the amounts. A recipient discloses the file keys of all bids to an auditor to let it reach the same result. A bid a recipient cannot open is unresolved, not invalid, as with negotiation offers (research question 17).

The witness service accepts version 4 and gives no result of its own for an auction sealed to recipients, as it cannot read the bids.

### 7.2 Version 5: a sealed reserve, the organiser's acceptance, best and final

For tenders, policy version 5 adds three optional terms to version 4, each fixed in the policy before any bid. Its hash uses the same label; versions 3 and 4 verify exactly as before.

```text
{ format: "mattering.auction-policy/5", …every version 4 field…,
  sealedReserve?: { commitment, envelope },
  acceptance?: { organiser, untilRound, which, confirm? },
  follows?: { policyHash, bidders } }
```

**Sealed reserve.** A reserve the bidders know exists but cannot read. `commitment` is a Pedersen commitment to the reserve, as for bids (section 7). `envelope` is a version 2 envelope for the release round, sealed to exactly the policy's `recipients`, with context `{ kind: "mattering.reserve/1", auctionId }`, holding as canonical JSON:

```text
{ format: "mattering.reserve/1", auctionId, amount, blinding }
```

A policy with `sealedReserve` must name recipients and must not also have `reserve`. Because the envelope is part of the policy, it is fixed before any bid and cannot go missing.

After step 4 of section 7, a judge that can open the bids opens the reserve and requires: the envelope checks out for this policy; the payload is canonical, names this `auctionId`, and opens `commitment`; `minBid ≤ amount ≤ maxBid`. Then:

- **Valid:** as version 4's reserve: no winner unless the best valid bid reaches it.
- **Invalid:** the auction is judged **as if there were no reserve**, and the result says why. An organiser who seals a bad reserve is bound to the best bid, not freed from it.
- **Unresolved** (the judge cannot open it): the auction has no result, as for unresolved bids.

The result reports `reserveMet`, and the amount only to a judge that opened the reserve. A recipient discloses the reserve's file key with the bids'.

**The organiser's acceptance.** `organiser` is an Ed25519 key used for nothing else, `untilRound` a beacon round after the release round, `which` is `"best"` or `"any"`, and `confirm`, if present, is `true`. The organiser may accept a valid bid until `untilRound`:

- **When no bid wins** because the reserve was not met, an acceptance makes a deal at the bid accepted (the best one only, under `"best"`). Every valid bid is binding until `untilRound`.
- **With `confirm`,** a winning bid is a conditional award: it is final only once the organiser accepts that bid in the window, and it lapses otherwise. Until then the result names it `provisional`, with no `winner`. Accepting any other bid does not confirm it, so only the winning bid is binding until `untilRound`; every other bid is released at the opening.

To accept bid *B*, the organiser logs any submission signed with `organiser` under *B*'s **acceptance policy**, a statement policy (section 8) derived from the auction and *B* so that none of its terms can be chosen later:

```text
{ format: "mattering.statement-policy/3",
  topic: "mattering.acceptance/1 " + policyHash + " " + envelopeId(B),
  beacon, witness, origin, cosigners, cosignerThreshold (the auction's),
  closeRound: untilRound, releaseRound: untilRound + 1, logFrom (free) }
```

The policy names the bid; what the entry seals is not judged, so nothing has to open. (Mattering seals the canonical JSON `{ format: "mattering.acceptance/1", auction: policyHash, envelopeId }`.) Only the organiser key's **first entry in the log after the auction's closing checkpoint** counts, whatever it is: a later one cannot come before it.

**Proof of an acceptance.** The proof is complete as soon as the log has been cosigned after the acceptance, not when the window closes:

```text
{ policy,            // the acceptance policy of the organiser's first entry
  entries,           // the log from the auction's closing checkpoint's size to the checkpoint's
  checkpoint }       // a checkpoint of the log, signed by the witness, with cosignature lines
```

Given the auction's own evidence, a judge requires: the checkpoint is for the auction's `origin` and signed by its `witness`; the auction's prefix and log up to its close, followed by `entries`, give exactly the checkpoint's size and root; and at least `cosignerThreshold` of the auction's cosigners cosigned it at a time before `untilRound`'s. With no cosigners that rests on the witness, which refuses entries under the acceptance policy once its close round is due (section 6). Then the organiser's first entry in `entries`, if any, must have a valid signature and name `policy`'s hash, and `policy` must be exactly the derived acceptance policy of a bid of this auction (any `logFrom`); otherwise the acceptance is invalid. An acceptance of a bid that is not valid, or not the best under `"best"`, is invalid too. The acceptance is **proven by** the first beacon round at or after the `cosignerThreshold`-th earliest such cosignature (the release round when there are no cosigners, and never earlier than it).

A deal by acceptance after no winner is marked `acceptedAfterNoWinner`, with `reserveMet` still false; a confirmed winner is marked `confirmed`. A proof that does not hold leaves the result unresolved; without a proof, the result is no winner (or, with `confirm`, the provisional award).

The witness service serves the log from a size to its end with a checkpoint cosigned at once by as many cosigners as answer (`witnessedLog`); a cosigner it asked within the last 3 seconds is asked on a later call.

**Best and final.** `follows` names the policy hash of an auction that ended with no winner, and the bidders invited to this one (their Ed25519 keys, sorted, each once). Each must bid with the key it used in the auction followed. A judge needs that auction's policy and its verified result, and requires the same `unit`, `rule` and `termSheet`. Then:

- a bid from a key not in `bidders` is **invalid**;
- a bid worse than the same bidder's valid bid in the auction followed (higher, for `"lowest-bid"`) is **invalid**;
- an invited bidder with no valid bid here keeps its earlier valid bid, which is judged with this auction's bids, marked `carried`, with the earlier auction's index and envelope id.

What bidders are told between the two auctions is not part of the protocol. Mattering's venue tells every invited bidder the same: that no bid was within the ceiling, that this is the final round, and that its earlier bid stands if it does not bid again.

Test vectors: `auction-v5.json` (a sealed reserve no bid meets, and the organiser's acceptance of the best bid, proven by a checkpoint cosigned at round 150 of a window that closes at round 200).

## 8. Sealed statements and the registry

A **statement** is text committed before a deadline and opened for everyone at a set round: a prediction, a decision, an answer.

**Statement policy**, identified by `H("mattering/statement-policy/v1", canonical(policy))`:

```text
{ format: "mattering.statement-policy/3", topic, beacon, closeRound, releaseRound, witness, origin, logFrom, cosigners, cosignerThreshold }
```

**Statement**, the sealed payload, at most 16,384 bytes as canonical JSON:

```text
{ format: "mattering.statement/1", policyHash, author, text }
```

The envelope's context is `{ kind: "mattering.statement/1", policyHash, author }`. The submission carries no commitment. Deadlines, receipts, cosignatures and verification are exactly as for bids: after release, a verifier checks the evidence and opens each on-time envelope, and a statement is valid if it is canonical, names this policy, and names the submitter as its author. One statement per author counts.

The **registry** is the witness log read as a public record: for any key, what it committed to, under which policy, and what each commitment opened to. The service in [service.md](service.md) serves this view. It is a convenience over the evidence, which anyone can fetch and check.

A statement proves that a key committed to some text before the close. It says nothing about who or what controls the key, or whether the same party also committed to the opposite under another key.

## 9. Sealed negotiation

Two parties, a **buyer** and a **seller**, each seal one offer per step, to the step's release round and to both parties only (version 2 envelopes, section 5). The offers open together. Neither side can see the other's before committing its own, and neither can change its own afterwards. Software agents acting for firms are the case in mind.

**Policy**, one per step, identified by `H("mattering/negotiation-policy/v1", canonical(policy))`:

```text
{ format: "mattering.negotiation-policy/1", negotiationId, step, previous, item, unit, minPrice, maxPrice,
  buyer: { signer, recipient }, seller: { signer, recipient }, rule: "midpoint-if-crossed",
  beacon, closeRound, releaseRound, witness, origin, logFrom, cosigners, cosignerThreshold }
```

`signer` is the Ed25519 key that signs a side's submissions; `recipient` is the age key its offers open to. `step` counts from 1, and `previous` is `""` for step 1 and the previous step's policy hash after. The buyer and the seller must have keys of their own.

**Offer**, the sealed payload, as canonical JSON:

```text
{ format: "mattering.offer/1", policyHash, side: "buyer" | "seller", signer, price }
```

The envelope is version 2, addressed to exactly the buyer's and the seller's recipients, with context `{ kind: "mattering.offer/1", policyHash, side }`. The submission carries no commitment.

**While sealed** the witness checks that a submission is signed by the buyer or the seller, names this step, and names an envelope locked to the step's release round, with the right context and addressed to both parties and nobody else. It cannot read the offer, then or later.

**After release** whoever can open the offers judges the step: the parties with their identities, or anyone a party gives the offers' file keys to. The evidence checks are those of section 7. Then, for each side, the first on-time offer counts. It is valid if it opens to a canonical offer for this step, from the side and signer that submitted it, with a whole price in range. If both are valid and the buyer's price is at least the seller's, there is a **deal at the midpoint**, rounded down; otherwise there is no deal at this step.

An offer the judge cannot open is **unresolved**, not invalid. A dishonest party can seal an offer the other party cannot open (section 5). Everyone who can open an offer reads the same one, so any two judges who can both judge a step agree. A shut-out party gets "unresolved" and can ask for the file key.

**A negotiation** is a chain of steps: numbered from 1, each naming the one before, with the same parties and terms, each closing after the previous one opened. A step with a deal ends it: later steps do not count.

What the log and cosigners add here is that both offers were in before the close and that neither can be swapped after the other is seen. What a negotiation does not give: an outsider cannot learn the outcome without a party's disclosure, and nothing stops a party from refusing to disclose.

### 9.1 Priced options: the `midpoint-then-options` rule

Under this rule only the base price is negotiated, as above, and the buyer chooses among options the seller has priced in a version 2 term sheet (section 10.3; design and reasons: [priced-options.md](priced-options.md)).

**Policy.** `rule` is `"midpoint-then-options"`, and the policy must name a `termSheet`. Under the rule, that sheet must be a version 2 sheet; under `midpoint-if-crossed`, a version 2 sheet is refused, so that no step is settled without the prices its sheet sets. `minPrice` and `maxPrice` bound base prices.

**Offer version 2**, the sealed payload:

```text
{ format: "mattering.offer/2", policyHash, side, signer, price, options }
```

The envelope's context is `{ kind: "mattering.offer/2", policyHash, side }`; a version 1 offer under this rule is refused while sealed, by its context. `price` is a base price. The **buyer's** `options` maps every option term in the sheet to one of its choice ids, and no other key; the **seller's** offer has no `options` field, since it accepted every choice when it wrote the sheet.

**Judging.** The judge needs the sheet itself, and checks that its hash is the policy's `termSheet` (check `term-sheet`); without it, or with another, the step cannot be judged. Offers are valid as above, and the buyer's must also name a valid choice for every option term. If both are valid and the buyer's base price is at least the seller's, there is a deal: the base price is the midpoint, rounded down; the deal price is that base's adjusted price under the buyer's choices (section 10.3). The result records the base price, the choices, the summed basis points and per-unit amounts, whether the floor applied, and the adjusted price.

**Limits** (section 10) apply to the adjusted price. Before sealing, the buyer's software checks the adjusted price of its own base with its own choices; the seller's checks the lowest adjusted price of its base, since it does not know the buyer's choices. The deal's base is never above the buyer's or below the seller's, and adjusted prices never fall as the base rises, so the deal is within what each side checked. Judged with a disclosed opening, the buyer's offer is within its mandate if the adjusted price of its base under its choices is; the seller's, if the adjusted price of its base under the buyer's choices is, or its lowest adjusted price when the buyer's offer is not valid.

### 9.2 Sealed prices per option: the `midpoint-per-option` rule

Under this rule the seller's room to move depends on one term, and stays sealed: the seller seals a price for each choice of that term, the buyer seals a price and its choices, and the deal uses the seller's price for the choice the buyer made (design and reasons: [sealed-option-prices.md](sealed-option-prices.md)).

**Policy.** `rule` is `"midpoint-per-option"`, and the policy names a version 2 `termSheet`, as in section 9.1, and the **sealed term**: `sealedTerm`, one of the term library's terms (section 10.3). The sheet must offer choices for that term, and none of them may carry an `adjust`: the term's effect on the price is in the seller's sealed prices, not on the sheet. Under any other rule a policy with `sealedTerm` is malformed. `minPrice` and `maxPrice` bound the buyer's price and every price the seller seals.

**Offer version 3**, the sealed payload:

```text
seller: { format: "mattering.offer/3", policyHash, side: "seller", signer, prices: { <choice id>: price, … } }
buyer:  { format: "mattering.offer/3", policyHash, side: "buyer",  signer, price, options }
```

The envelope's context is `{ kind: "mattering.offer/3", policyHash, side }`; a version 1 or 2 offer under this rule is refused while sealed, by its context. The **seller's** `prices` names one or more choices of the sealed term, and no other key, each with a whole price in range; a choice it leaves out is one it will not deal on at this step. The **buyer's** `options` is as in offer version 2: a choice for every option term, the sealed term included.

**Judging.** As in section 9.1, the judge needs the sheet (check `term-sheet`). Offers are valid as above. If both are valid, the seller's price is its price for the buyer's choice of the sealed term; if it gave none, there is no deal at this step. If the buyer's price is at least that price, there is a deal: the base price is their midpoint, rounded down, and the deal price is that base's adjusted price under the buyer's choices (section 10.3). The sealed term adds nothing to the adjustment, since its choices carry none. The result records, as in section 9.1, the base price, the choices and the adjusted price, and as the seller's offer the price that was used. Once a step opens, both parties see the seller's whole price list, as any offer opens whole.

**Limits.** Each side's limit applies to the adjusted price. Before sealing, the buyer's software checks the adjusted price of its price under its choices, against its single limit or, with a version 3 mandate, against its limit for its choice of the sealed term. The seller's software checks each of its prices against its limit for that choice (or its single limit), at the lowest adjusted price of that price, since it does not know the buyer's other choices. Judged with a disclosed opening, the buyer's offer is within its mandate as just described; the seller's, if every price it sealed, adjusted under the buyer's choices (or at its lowest adjusted price when the buyer's offer is not valid), is within its limit for that price's choice.

## 10. Agent mandates

A **mandate** is an organisation's signed statement that an agent's key may negotiate for it, on one side, in one unit, up to a limit, until a time (label `mattering/mandate/v1`, signed with the organisation's Ed25519 key):

```text
{ format: "mattering.mandate/1", organisation, organisationName, agent, side, unit, limit, expires, signature }
```

`limit` is not the limit: it is a Pedersen commitment to it, as in section 7. The limit is the agent's walk-away price, which the other side must not learn. The commitment hides it and fixes it. The organisation keeps the **opening** (`limit` and the blinding) and gives it to its agent privately.

A negotiation party may carry its mandate in the policy: `buyer: { signer, recipient, mandate }`. It is public, so the other side sees, before negotiating, which organisation key stands behind the agent. A policy is malformed, and a witness refuses it, if a mandate is not signed by the organisation key it names, is for another agent, side or unit, or expires before the close round's scheduled time.

**Judging with mandates.** For each valid offer from a side with a mandate, the step result says whether the price was **within** the mandate (a buyer's agent at or below the limit, a seller's at or above), **beyond** it, **undisclosed** (no opening given), or that the opening given does not match the commitment. This does not change the outcome: two judges, one with an opening and one without, must reach the same deal. An offer beyond its mandate still counts, and shows that the agent exceeded its authority, which is a matter between the agent and its organisation. An agent's software can refuse to seal an offer beyond its own mandate (`prepareOffer` given the opening), but a dishonest agent can skip that.

What this gives: the other side knows who stands behind the agent and cannot learn its limit; the organisation cannot later claim a different limit, because the commitment fixes it; and anyone shown the opening can tell whether a deal was within authority. What it does not give: proof that an offer was within the mandate without revealing the limit. That needs a range proof (research question 9), which the commitment's generators were chosen to allow later. Nor does it show that the organisation key belongs to the organisation named.

### 10.1 Verified organisations

A mandate says which organisation key signed it. A **verified organisation** ties that key to a domain the organisation controls, so a counterparty sees "harrowsupplies.example" rather than a name anyone could type.

**Mandate version 2** adds the domain, inside the signature (label `mattering/mandate/v2`):

```text
{ format: "mattering.mandate/2", organisation, organisationName, domain, agent, side, unit, limit, expires, signature }
```

Everything else is as in version 1, and version 1 mandates remain valid; they are simply not tied to a domain. `domain` is a lowercase host name of at least two labels, letters, digits and hyphens only (international names in their `xn--` form), at most 253 characters, and not an IP address.

**Publishing the key.** The organisation publishes its organisation keys in either or both of two places:

- **A well-known file** at `https://<domain>/.well-known/mattering.json`, served over HTTPS from exactly that host, without redirects, at most 16 KiB:

  ```text
  { "format": "mattering.organisation/1", "domain": "<domain>", "name": "<optional display name>", "keys": ["<Ed25519 public key, 64 hex>", …] }
  ```

  `domain` must equal the host it was fetched from. `keys` lists one to twenty keys. Other fields are ignored, so the file can grow.
- **DNS TXT records** at `_mattering.<domain>`, one key per record: `mattering-key=<Ed25519 public key, 64 hex>`. A record split into several strings is read as their concatenation.

**Checking.** A mandate's organisation is verified at a time *t* if, at *t*, its `domain` publishes its `organisation` key in the well-known file or in DNS. The check fetches the file first and asks DNS only if the file does not list the key. A check records the domain, the key, where the key was found, the file's `name` if it gave one, and *t*.

What it gives: at the time of the check, whoever controlled the domain's website or DNS authorised the key that signed the mandate. What it does not give: that the check would still pass later, or did earlier (keys can be withdrawn; a verifier who checks after the fact sees today's file, not the one at the deal, so the platform records each check with its time); that the domain belongs to the company the name suggests (a domain is only as good as its registration); protection from someone who controls the domain's web host or DNS, or the DNS resolver asked; or anything about the organisation's `organisationName` or the file's `name`, which are the organisation's own words.

### 10.2 Term sheets

A term sheet fixes what is being sold before the first round, so a deal cannot be agreed for one thing and then be said to have been for another (the "deal-scope shift" agent-to-agent benchmarks report). It is a JSON object, read strictly (unknown fields are refused, since they would change the hash unseen):

```json
{
  "format": "mattering.term-sheet/1",
  "title": "500 galvanised steel brackets, type B-112",
  "product": { "name": "Steel bracket B-112", "identifier": "SKU 88-112-G" },
  "quantity": { "amount": 500, "unit": "units" },
  "specification": "…", "delivery": "…", "payment": "…",
  "priceCovers": "Price per unit, delivery included, VAT excluded.",
  "other": [{ "label": "Warranty", "text": "…" }],
  "attachments": [{ "name": "Drawing B-112 rev C.pdf", "sha256": "<64 hex>", "bytes": 48213, "mediaType": "application/pdf" }]
}
```

Only `format` and `title` are required. `title` is a line of at most 200 characters, and is the session's item. `quantity.amount` is a whole number of at least 1. Text fields are at most 4000 characters; there are at most 20 `other` terms, each label once, and at most 20 attachments; the whole sheet is at most 32 KiB in canonical form. An attachment is fixed by the plain SHA-256 of its bytes (what `sha256sum` prints) and its size; the document itself travels separately, and anyone holding it can check it.

**Hash.** `termSheetHash` = SHA-256 over the label `mattering/term-sheet/v1`, a zero byte, and the sheet's canonical form (section 2). A sealed auction policy (version 4) and a negotiation policy may carry it as `termSheet`. It is then part of what every bid and offer is signed against, and in a negotiation every step must carry the same one. The policy formats are unchanged otherwise: `termSheet` is an optional field, like `reserve`. A verifier given the sheet checks that it hashes to the policy's `termSheet` (`termSheetProblem`).

**On the platform.** Every session has a term sheet: one created with only `terms.item` gets a sheet of that item alone. A session created with `terms.sheet` takes its item from the sheet's title, puts the hash in every round's policy, shows the sheet and its hash in its views, and includes the sheet in its evidence. The SDK checks the sheet against its hash when it joins, can refuse unless it is the sheet its owner approved (`expectTermSheet`), pins the hash, and refuses to seal under any round's policy that names other terms. `verify` reports the hash the result is for.

What it gives: every party, and anyone checking afterwards, can tell exactly which terms each offer and bid was made on, and that they did not change between joining and the result. What it does not give: any interpretation of the terms; that what is delivered matches them (Mattering cannot see a delivery; the parties, or a payment that carries the hash, can check against it); or a binding agreement. The record is non-binding, and enforcement stays with the parties, through payment or their own contract.

### 10.3 Priced options

A seller often prices its terms rather than reopening them: a discount for paying early, a lower price at volume, a charge for express delivery. **Term sheet version 2** carries those options, so the buyer can choose among them while only the price is negotiated (design and reasons: [priced-options.md](priced-options.md)).

Version 2 (`"format": "mattering.term-sheet/2"`) is version 1 plus two fields, read as strictly:

- **`options`**, required: one to three entries, each for a different term from the **term library**:

  | Term | Value | Meaning |
  | --- | --- | --- |
  | `payment` | `{ "netDays": 0–365 }` | Payment is due this many days after the invoice |
  | `payment` | `{ "withinDaysOfDeal": 0–365 }` | Paid at most this many days after the deal; earlier is allowed. For paying an invoice that already exists early |
  | `delivery` | `{ "withinDays": 0–365 }` | Delivered at most this many days after the deal; earlier is allowed |
  | `quantity` | `{ "units": 1 or more }` | This many units |

  All of a term's choices use the same value: `payment` is measured either from the invoice (`netDays`) or from the deal (`withinDaysOfDeal`), never both in one sheet. An entry is `{ term, default, choices }`. `choices` has two to six choices `{ id, value, adjust? }`, with distinct ids (lowercase letters, digits and hyphens, at most 32 characters) and distinct values; `default` is one of the ids. `adjust`, if present, is `{ basisPoints?, perUnit? }` with at least one of them: `basisPoints` a whole number from −5000 to 5000 (−200 is 2% off the base price), `perUnit` a whole number of minor units per unit, positive or negative. A term with choices is not also fixed in the sheet: `quantity` choices replace `quantity`, and `payment` or `delivery` choices replace the free-text field of the same name. A sheet is refused if the lowest `basisPoints` of each term add up to −10000 or less, so that no combination reaches −100%.
- **`adjustedPriceAtLeast`**, optional: a whole number, the seller's floor.

The hash is computed as for version 1, with the same label; the `format` field tells the versions apart.

**The adjusted price.** For a base price *b* and one choice per term, the chosen `basisPoints` add up to *B* and the chosen `perUnit` amounts to *U*. The adjusted unit price is ⌊(*b* × (10000 + *B*) + 10000 × *U*) ÷ 10000⌋, computed exactly and rounded down once; never below zero; and raised to `adjustedPriceAtLeast` if it is below it (`adjustedPrice`). Because no combination reaches −100%, the adjusted price never falls as the base price rises. The **lowest adjusted price** of a base is the lowest it can become under any combination: with adjustments adding up, that takes, for each term, the choice that lowers the price most (`lowestAdjustedPrice`). It is what a seller checks its limit against, since it seals before it knows the buyer's choices.

The negotiation rule that applies these prices, `midpoint-then-options`, and the offers that carry the buyer's choices are in section 9.1. A term whose prices the seller seals instead of publishing is in section 9.2. Priced options in sealed-bid auctions are not yet part of this protocol.

### 10.4 Limits per choice: mandate version 3

Under the `midpoint-per-option` rule (section 9.2), a side's limit can depend on its choice of the sealed term. **Mandate version 3** commits to one limit per choice (label `mattering/mandate/v3`):

```text
{ format: "mattering.mandate/3", organisation, organisationName, domain?, agent, side, unit, term, limits: { <choice id>: <commitment>, … }, expires, signature }
```

`term` is a term from the term library; `limits` maps one to six choice ids to Pedersen commitments, each made with its own blinding, as version 1's `limit`. `domain` is optional and checked as in version 2. The **opening** is `{ limits: { <choice id>: { limit, blinding }, … } }`. A policy with a version 3 mandate is malformed unless its rule is `midpoint-per-option`, its `sealedTerm` is the mandate's `term`, and every choice the mandate names is a choice of that term in the sheet. A choice the sheet offers but the mandate does not name is one the side has no authority to deal on: an offer that would deal on it is **beyond** the mandate.

Judging is as in section 10, with the limit for the choice in question (section 9.2). When a status depends on several prices, the worst one is reported, in the order undisclosed, opening invalid, beyond, within.

What it adds to section 10: the other side cannot learn how the side's room varies with the term, and the organisation cannot later claim a different limit for any choice. What it does not add: anything beyond section 10. As there, an offer beyond the mandate is detected afterwards, given the opening, not prevented.

## 12. Agreement records

An **agreement record** states what was agreed in a session that ended in a deal, or in an auction with a winner: the parties, the term sheet and the buyer's choices, the price and how it was reached, and when. Its issuer signs it; the parties' organisations may accept it. It never carries a limit, a mandate's opening, a sealed offer other than the deciding outcome, a losing bid, or a rule set's content. The reasons for each choice are in [agreement-record.md](agreement-record.md).

```text
{
  format: "mattering.agreement/1",
  session: { id, mechanism, rule, rounds: [policy hash, …], origin },
  terms: { termSheet, sheet, choices? },
  price: { unit, price, base?, sellerPrice?, basisPoints?, perUnit?, atFloor? },
  parties: [ { role, label, signer?, mandate?, organisation?: { key, name, domain?, check?: { foundIn, at } }, authority? }, … ],
  agreedAt: { round, beaconRound, time },
  rules?: [ { by, hash }, … ],
  references?: [ { by, kind, id }, … ],
  supersedes?,
  issuer: { key, name },
  signature,
  acceptances?: [ { role, organisation, signature }, … ]
}
```

A record is read strictly: unknown or missing fields, and any of these, make it malformed:

- `session.mechanism` is `negotiation` (rules as in section 9) or `sealed-bid-auction` (`highest-bid` or `lowest-bid`, one round); `session.rounds` holds 1 to 50 policy hashes, in order, and `agreedAt.round` is their count.
- `terms.sheet` must hash to `terms.termSheet` (section 10.2). Under `midpoint-then-options` and `midpoint-per-option`, `terms.choices` must be a valid set of choices for the sheet, and `price` must carry `base`, `basisPoints`, `perUnit` and `atFloor` (and `sellerPrice` under `midpoint-per-option`), with `price` equal to the adjusted price of `base` for those choices (section 10.3). Under other rules, neither choices nor the breakdown appear.
- `parties` is the buyer and the seller, or an auction's `organiser` and `winner`. Every party but the organiser has a `signer`, the agent key that signed its offers or bids. `mandate` is the hash of the party's public mandate, `H("mattering/mandate-hash/v1", canonical(mandate))`; `organisation` is the key, name and domain from that mandate, with `check` the issuer's domain check (section 10.1) if one passed; `authority` (`within`, `beyond` or `undisclosed`) appears only with a mandate.
- `agreedAt.beaconRound` is the deciding round's release round, and `agreedAt.time` its scheduled time (section 4) in UTC, to the second.
- `rules` holds at most one `{ by: "buyer" | "seller", hash }` per side, for negotiations only; `references` holds 1 to 10 of the parties' own references, `by` a party's role; `supersedes` is an earlier record's hash.
- At most 64 KiB in canonical form.

**Hash and signatures.** `agreementHash = H("mattering/agreement/v1", canonical(record without signature and acceptances))`. The issuer signs the same canonical form under the same label (section 2), with the key `issuer.key`. An acceptance is the organisation key's signature, under the label `mattering/agreement-acceptance/v1`, over `{ agreement: agreementHash, role, organisation }`, where `organisation` is that party's `organisation.key`; at most one per party. Acceptances are outside the hash, so adding one changes neither the hash nor the issuer's signature.

**Checking.** A verifier reports the highest level every check reached:

1. **Signed:** the record is well formed, the issuer's signature holds, and so does every acceptance. Whether the issuer is trusted is the reader's choice; a verifier given trusted issuer keys says whether this one is among them.
2. **Consistent:** given the session's evidence, every round's policy hashes to `session.rounds` in order, the rounds chain (section 9), each policy names the record's session id, rule, origin, term sheet and unit, and each side's signer and mandate are the record's. The evidence of every round checks out as in section 6, without opening anything. For an auction, the winner's key submitted a bid on time. `agreedAt` is the last round's release.
3. **Re-judged:** given the file keys of the deciding round, judging the session gives a deal (or a winner) in that round, at the record's price, with its choices and breakdown (or to the winner's key, at that amount).

A record that does not reach level 2 is the issuer's statement, not proof. Level 3 needs file keys the record does not carry: they show each side's final offer, which the parties disclose only to whom they choose.

## 13. Things this design does not do

- Keep a version 1 envelope secret after its release round. A version 2 envelope stays secret after it only from those who are not its recipients, and only as long as they keep it so.
- Prove a range, or anything else, about a sealed value before it opens.
- Store envelopes durably. Whoever needs an envelope opened must keep it.
- Identify or authenticate agents. A submitter is a public key, and what that key stands for is someone else's problem.
