# rightnow-client

Read the data a RightNow user has shared with your app. The server holds only
ciphertext; decryption happens in your process.

```ts
import { connectString, generateKeypair, RightNowClient, toBase64Url } from "rightnow-client";

// Once: make a key, keep the private half, give the user the connect code.
const pair = generateKeypair();
console.log(toBase64Url(pair.privateKey), connectString(pair.publicKey, "My dashboard"));

// The user pastes it into RightNow (Settings, Connected apps, Add app) and gives
// you back the grant code.
const client = new RightNowClient({ grant: process.env.GRANT!, privateKey: process.env.KEY! });
let cursor: string | undefined; // persist this between runs
const { records, cursor: next } = await client.pullAll({ since: cursor });
for (const r of records) {
    if (r.kind === "entry") console.log(r.date, r.hour, r.activity); // keep by r.recordId
    if (r.kind === "deleted") console.log("remove", r.recordId);
}
cursor = next;
```

## Install

The package is private and on no registry. Run it from a clone of the RightNow
repository:

```sh
bun install                 # at the repository root
bun sdk/src/cli.ts --help
```

To use it from another project, depend on the clone's `sdk` folder:
`bun add rightnow-client@file:/path/to/rightnow/sdk`, or add that project to the
same workspace and use `"rightnow-client": "workspace:*"`. Bun runs the
TypeScript source. Node needs the build first: `cd sdk && bun run build`, then
`node sdk/dist/cli.js`. Node 18 or newer (`@noble` declares 20.19 as its
minimum).

## CLI

From the repository root:

```sh
bun sdk/src/cli.ts init --name "My server"      # prints the connect code
bun sdk/src/cli.ts connect 'rightnow-grant:v1:...'
bun sdk/src/cli.ts export --format json --out rightnow.json
bun sdk/src/cli.ts export --format csv --out rightnow.csv   # rightnow-2026.csv, one per year
```

`export` is incremental and safe to run from a systemd timer. `--year` writes
exactly `--out`. `--metric feeling` exports feelings. JSON is the app's backup
format; CSV is the app's year grid. Key, grant, state and output are 0600.

## Records

| kind | fields |
|---|---|
| `entry` | `date` "YYYY-M-D", `hour` 0-23, `activity` index or null, `feeling` 0-5 or null (only if shared), `source` manual / health / transit |
| `note` | `date`, `text` |
| `taxonomy` | `activities`: `{index, name, color, icon, skipFeeling}` |

Every record also has `recordId`, `updatedAt` (epoch ms) and `deleted`. A
deletion is `{kind: "deleted", recordId, updatedAt, deleted: true}`: it names no
date, so keep your copies by `recordId`. Feelings are 0 Terrible, 1 Poor, 2 Ok,
3 Neutral, 4 Good, 5 Great.

`date` and `hour` are the user's local wall clock at the time of logging (the
app's grid is always local). They carry no time zone.

## REST contract

`Authorization: Bearer <token>`, the last field of the grant code. 60 requests per
minute per grant. Any origin. Errors are `{"error": "..."}` with 400, 401
(revoked or unknown token), 404 or 429 (`Retry-After` seconds).

```
GET /v1/grant
  -> { grantId, wrappedKey: { ephemeralPub, nonce, ciphertext }, createdAt }
GET /v1/grant/records?since=<cursor>&limit=<1..1000>
  -> { records: [{ recordId, ciphertext, nonce, deleted, updatedAt }], cursor, more }
```

`cursor` is opaque. Send it back as `since`. Repeat while `more` is true. Records
come in the order the server received them. A changed record comes again with
the same `recordId`: replace your copy. `deleted: true` means remove it (after
it decrypts, see below).

A new connection fills as the user's devices send the history, so early pulls
can be partial.

## Crypto

All binary fields in JSON are lowercase hex. The connect and grant codes use
base64url without padding.

- Connect code: `rightnow-connect:v1:<base64url X25519 public key>:<percent-encoded UTF-8 name>`
- Grant code: `rightnow-grant:v1:<grant id>:<token>:<grant key fingerprint>`.
  The token is sent as written. The fingerprint never goes to the server.
- Grant key (32 bytes):
  `shared = X25519(private, ephemeralPub)`;
  `key = HKDF-SHA256(ikm=shared, salt=ephemeralPub(32) || yourPub(32), info="rightnow-grant-v1", 32)`;
  `grantKey = XChaCha20-Poly1305-decrypt(key, nonce(24), ciphertext(32 + 16 tag), aad=empty)`
- Fingerprint check, required:
  `base64url(SHA-256("rightnow-grant-v1/fingerprint" || grantKey)[0..16])` (the
  label as UTF-8 bytes, no separator) must equal the one in the grant code.
- Record keys: `dataKey = HKDF-SHA256(grantKey, salt=empty, info="rightnow-grant-v1/data", 32)`,
  `idKey` the same with info `"rightnow-grant-v1/id"`
- Record: `padded = XChaCha20-Poly1305-decrypt(dataKey, nonce(24), ciphertext, aad)`
  where `aad` is the UTF-8 string
  `rightnow-grant-v1/record|<recordId>|<0 or 1 for deleted>|<updatedAt in decimal>`.
  Remove PKCS#7 padding (block 128). If `deleted` is false, parse the UTF-8 JSON;
  `k` is the kind. A deletion has an empty payload (one block of padding).
- `recordId = hex(HMAC-SHA256(idKey, input))` with input `entry|<date>|<hour>`,
  `note|<date>|` or `taxonomy||`

The server can't read records, change them, move one to another id, turn a live
one into a deletion or substitute its own grant key. It can still withhold
records or replay an older version of one.

```python
# pip install pynacl cryptography
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from nacl.bindings import crypto_aead_xchacha20poly1305_ietf_decrypt as xopen
import base64, hashlib, json

def kdf(ikm, salt, info):
    return HKDF(hashes.SHA256(), 32, salt, info).derive(ikm)

def open_grant_key(private_raw, wrapped, fingerprint):
    private = X25519PrivateKey.from_private_bytes(private_raw)
    mine = private.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    eph = bytes.fromhex(wrapped["ephemeralPub"])
    key = kdf(private.exchange(X25519PublicKey.from_public_bytes(eph)), eph + mine, b"rightnow-grant-v1")
    grant_key = xopen(bytes.fromhex(wrapped["ciphertext"]), None, bytes.fromhex(wrapped["nonce"]), key)
    digest = hashlib.sha256(b"rightnow-grant-v1/fingerprint" + grant_key).digest()[:16]
    if base64.urlsafe_b64encode(digest).rstrip(b"=").decode() != fingerprint:
        raise ValueError("grant key does not match the grant code")
    return grant_key

def open_record(grant_key, record):
    data_key = kdf(grant_key, None, b"rightnow-grant-v1/data")
    aad = "rightnow-grant-v1/record|{}|{}|{}".format(
        record["recordId"], 1 if record["deleted"] else 0, record["updatedAt"]).encode()
    padded = xopen(bytes.fromhex(record["ciphertext"]), aad, bytes.fromhex(record["nonce"]), data_key)
    if record["deleted"]:
        return None
    return json.loads(padded[:-padded[-1]])
```
