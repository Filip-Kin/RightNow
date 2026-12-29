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
    if (r.kind === "entry" && !r.deleted) console.log(r.date, r.hour, r.activity);
}
cursor = next;
```

## CLI

```sh
rightnow-client init --name "My server"      # prints the connect code
rightnow-client connect 'rightnow-grant:v1:...'
rightnow-client export --format json --out rightnow.json
rightnow-client export --format csv --out rightnow.csv   # rightnow-2026.csv, one per year
```

`export` is incremental and safe to run from a systemd timer. `--year` writes
exactly `--out`. `--metric feeling` exports feelings. JSON is the app's backup
format; CSV is the app's year grid. Key, grant, state and output are 0600.

The package is not on a registry. Build and run it from the repo:
`cd sdk && bun install && bun run build && node dist/cli.js --help`.
Node needs 18 or newer (`@noble` declares 20.19 as its minimum).

## Records

| kind | fields |
|---|---|
| `entry` | `date` "YYYY-M-D", `hour` 0-23, `activity` index or null, `feeling` 0-5 or null (only if shared), `source` manual / health / transit |
| `note` | `date`, `text` |
| `taxonomy` | `activities`: `{index, name, color, icon, skipFeeling}` |

Every record also has `recordId`, `updatedAt` (epoch ms) and `deleted`. Dates and
hours are the user's local wall clock. No timezone is recorded. Feelings are
0 Terrible, 1 Poor, 2 Ok, 3 Neutral, 4 Good, 5 Great.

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
the same `recordId`: replace your copy. `deleted: true` means remove it.

## Crypto

All binary fields in JSON are lowercase hex. The connect and grant codes use
base64url without padding.

- Connect code: `rightnow-connect:v1:<base64url X25519 public key>:<percent-encoded UTF-8 name>`
- Grant code: `rightnow-grant:v1:<grant id>:<token>`. The token is sent as written.
- Grant key (32 bytes):
  `shared = X25519(private, ephemeralPub)`;
  `key = HKDF-SHA256(ikm=shared, salt=ephemeralPub(32) || yourPub(32), info="rightnow-grant-v1", 32)`;
  `grantKey = XChaCha20-Poly1305-decrypt(key, nonce(24), ciphertext(32 + 16 tag), aad=empty)`
- Record keys: `dataKey = HKDF-SHA256(grantKey, salt=empty, info="rightnow-grant-v1/data", 32)`,
  `idKey` the same with info `"rightnow-grant-v1/id"`
- Record: `padded = XChaCha20-Poly1305-decrypt(dataKey, nonce(24), ciphertext, aad=empty)`;
  remove PKCS#7 padding (block 128); parse UTF-8 JSON. `k` is the kind.
- `recordId = hex(HMAC-SHA256(idKey, input))` with input `entry|<date>|<hour>`,
  `note|<date>|` or `taxonomy||`

`deleted` and `updatedAt` are not authenticated, and the wrapped key does not
prove who made it. The design keeps the server from reading data. It does not
protect a consumer from a hostile server.

```python
# pip install pynacl cryptography
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from nacl.bindings import crypto_aead_xchacha20poly1305_ietf_decrypt as xopen
import json

def kdf(ikm, salt, info):
    return HKDF(hashes.SHA256(), 32, salt, info).derive(ikm)

def open_grant_key(private_raw, wrapped):
    private = X25519PrivateKey.from_private_bytes(private_raw)
    mine = private.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    eph = bytes.fromhex(wrapped["ephemeralPub"])
    key = kdf(private.exchange(X25519PublicKey.from_public_bytes(eph)), eph + mine, b"rightnow-grant-v1")
    return xopen(bytes.fromhex(wrapped["ciphertext"]), None, bytes.fromhex(wrapped["nonce"]), key)

def open_record(grant_key, record):
    data_key = kdf(grant_key, None, b"rightnow-grant-v1/data")
    padded = xopen(bytes.fromhex(record["ciphertext"]), None, bytes.fromhex(record["nonce"]), data_key)
    return json.loads(padded[:-padded[-1]])
```
