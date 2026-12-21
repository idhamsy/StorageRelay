# ECS1: the StorageRelay encrypted file format

Status: version 1, stable; section 6.6 defines the split form of long names. Reference
implementation: `packages/crypto` (`@storagerelay/crypto`). Known-answer vectors:
`packages/crypto/vectors/ecs1-vectors.json`, and for long names
`packages/crypto/vectors/ecs1-long-name-vectors.json`.

This document is the specification. It is meant to be enough, together with the test vectors,
to write an independent encryptor or decryptor that is byte-compatible with the reference
implementation. Where the reference implementation and this document disagree, that is a bug;
please report it.

The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.

## 1. Overview and goals

StorageRelay backs files up to storage providers it does not trust. Every file is encrypted
on the way out with a key the provider never sees, and every file and directory name is
encrypted separately. ECS1 is the container format for file contents plus the encoding for
names.

Goals:

- **Confidentiality and integrity of file contents and names** against anyone who does not hold
  the master key, including the storage provider.
- **Streaming with bounded memory.** Encryption and decryption hold one chunk at a time
  (default 1 MiB). No step needs the whole file.
- **Sizes known up front.** The ciphertext size is a function of the plaintext size and chunk
  size, so an upload can declare `Content-Length` before encrypting.
- **Resumable, range-wise encryption.** Any contiguous range of whole chunks can be encrypted
  on its own, given the per-file key material, so large files can be uploaded part by part
  across separate, retryable steps.
- **Truncation, reordering and splicing are detected** within a file.
- **Only standard primitives available in WebCrypto**: AES-256-GCM, HKDF-SHA-256,
  HMAC-SHA-256, SHA-256. No third-party cryptography.

Non-goals: hiding file sizes, counts, directory structure or timestamps (see section 9);
password-based keys; binding a file's contents to its name or path; key rotation in place.
The key id identifies which master key encrypted a file; because the header hash covers the
key id and the wrapped file key (section 3), rotating to a new master key requires
re-encrypting each file.

The file construction is the STREAM construction used by age and Tink's streaming AEAD: a
per-file random key, a per-file random nonce prefix, a chunk counter in the nonce, and a
"last chunk" flag, with the full header bound into every chunk's associated data.

### Notation

- `a || b`: concatenation of byte strings.
- `u8(x)`, `u32be(x)`, `u64be(x)`: unsigned big-endian integers of 1, 4 and 8 bytes. All
  integers in the format are big-endian.
- `utf8(s)`: the UTF-8 encoding of string `s`, with no byte order mark added or removed and no
  Unicode normalization.
- `X[a..b]`: bytes `a` (inclusive) to `b` (exclusive) of `X`.
- `SHA-256(m)`: FIPS 180-4. `HMAC-SHA-256(k, m)`: RFC 2104 with SHA-256.
- `HKDF-SHA-256(salt, ikm, info, L)`: RFC 5869, output length `L` bytes.
- `AES-256-GCM-Encrypt(K, N, A, P)`: NIST SP 800-38D with a 32-byte key `K`, a 12-byte nonce
  `N`, associated data `A`, plaintext `P`. It returns `C || T` where `C` has the length of `P`
  and `T` is the 16-byte tag. `AES-256-GCM-Decrypt` is its inverse and fails if the tag does
  not verify. Every use in ECS1 has a 12-byte nonce and a 16-byte tag.

## 2. Keys

### 2.1 Master key

The master key `M` is 32 bytes from a cryptographically secure random generator. It is stored
and exchanged as standard base64 (RFC 4648 section 4). Encoders MUST emit the canonical padded
form: 44 characters. Decoders MAY accept unpadded or non-canonical forms that decode to exactly
32 bytes (the reference implementation does). Anything that does not decode to exactly 32 bytes
MUST be rejected. There is no password-based derivation.

### 2.2 Key id and fingerprint

```
key_id      = SHA-256(M)[0..8]            (8 bytes)
fingerprint = lowercase hex(key_id)       (16 characters)
```

The key id is written into every file header so a decryptor can tell "wrong key" apart from
"corrupted file", and so users can match a backup to its key: it identifies which master key
encrypted a file. It does not make in-place key rotation possible: because the header hash
covers the key id and the wrapped file key (section 3), rotating to a new master key requires
re-encrypting each file. The fingerprint is what the UI and CLI display; the master key itself
is never displayed. The key id does not help recover `M`, provided `M` is 32 uniformly random
bytes; a key derived from a password or phrase can be guessed offline from any file header.

Example: for `M` = 32 zero bytes the fingerprint is `66687aadf862bd77`; for the vector key
`M` = bytes `01 02 .. 20` it is `ae216c2ef5247a37`.

### 2.3 Subkeys (HKDF)

Three subkeys are derived from `M`, each with its own HKDF-SHA-256 call (same salt, different
info, output length 32 bytes):

```
salt = utf8("edgecrypt-sync/v1")                                  (17 bytes)

file_key_wrap_key = HKDF-SHA-256(salt, M, utf8("ecs/v1/file-key-wrap"), 32)   AES-256-GCM key
name_enc_key      = HKDF-SHA-256(salt, M, utf8("ecs/v1/name-enc"),      32)   AES-256-GCM key
name_siv_key      = HKDF-SHA-256(salt, M, utf8("ecs/v1/name-siv"),      32)   HMAC-SHA-256 key
```

The salt keeps the project's former name, edgecrypt-sync, and never changes (section 10).

Because `L = 32` equals the SHA-256 output length, each derivation is exactly:

```
PRK    = HMAC-SHA-256(key = salt, message = M)
subkey = HMAC-SHA-256(key = PRK,  message = info || 0x01)
```

**The name-siv HMAC key is 32 bytes**, the HKDF output above. It is not the 64-byte key that
WebCrypto produces by default when deriving an HMAC-SHA-256 key without an explicit length
(those two choices give different MACs). In WebCrypto, derive it with
`{ name: "HMAC", hash: "SHA-256", length: 256 }`.

The vectors pin all three derivations (section 8): `name_siv_hmac_of_test` is
`HMAC-SHA-256(name_siv_key, utf8("test"))`, and `file_key_wrap_of_zero` is the wrapped form
(section 2.4) of a 32-byte all-zero file key under a 12-byte all-zero iv.

### 2.4 File key and its wrapping

Each file has its own `file_key`: 32 fresh random bytes, used as an AES-256-GCM key for that
file's chunks only. It is stored in the file header, wrapped under `file_key_wrap_key`:

```
wrap_iv          = 12 fresh random bytes
wrapped_file_key = wrap_iv || AES-256-GCM-Encrypt(file_key_wrap_key, wrap_iv,
                                                  utf8("ecs/v1/file-key"), file_key)
```

The associated data is the 15 ASCII bytes `ecs/v1/file-key`. Layout of the 60-byte result:

| Offset | Length | Field                          |
| -----: | -----: | ------------------------------ |
|      0 |     12 | `wrap_iv`                      |
|     12 |     32 | encrypted file key             |
|     44 |     16 | GCM tag                        |

Unwrapping MUST verify the tag; a failure means the header was altered or made under a
different key with a colliding key id, and is an integrity error.

### 2.5 Nonce prefix

Each file also has `nonce_prefix`: 8 fresh random bytes, stored in the header. Together with
the chunk index it forms each chunk's nonce (section 4).

The file key, nonce prefix and wrap iv MUST come from a cryptographically secure random
generator. The reference implementation accepts explicit values for them only so that test
vectors can be produced; production code MUST NOT supply them (see section 9.3).

## 3. Header

Every ECS1 file starts with a fixed 96-byte header:

| Offset | Length | Field              | Encoding / rule                                                                |
| -----: | -----: | ------------------ | ------------------------------------------------------------------------------ |
|      0 |      4 | `magic`            | ASCII `ECS1` = `45 43 53 31`                                                   |
|      4 |      1 | `version`          | `u8`, MUST be `1`                                                              |
|      5 |      8 | `key_id`           | `SHA-256(M)[0..8]` (section 2.2)                                               |
|     13 |      4 | `chunk_size`       | `u32be`, `16 <= chunk_size <= 4,194,304` (4 MiB); default 1,048,576 (1 MiB)    |
|     17 |      8 | `nonce_prefix`     | random (section 2.5)                                                           |
|     25 |     60 | `wrapped_file_key` | section 2.4 (iv at 25..37, encrypted key at 37..69, tag at 69..85)             |
|     85 |      8 | `plaintext_size`   | `u64be`, exact plaintext length in bytes                                       |
|     93 |      3 | `reserved`         | MUST be `00 00 00`                                                             |

A decoder MUST reject (as a format error) a header with the wrong magic, a version other
than 1, a chunk size outside `[16, 4194304]`, or non-zero reserved bytes. In particular a
decoder MUST reject any chunk size larger than 4,194,304 bytes (4 MiB) as a format error
[`FormatError` in the reference implementation], and writers MUST NOT produce one. The bound
keeps every valid file decryptable within a 128 MB Cloudflare Worker isolate: chunk sizes of
64 MiB were measured at 431 to 562 MB peak memory.

`plaintext_size` is a 64-bit field, but the reference implementation works with integers up
to 2^53 - 1 and rejects larger values as a format error; writers MUST NOT produce them.

The header hash binds the header to every chunk:

```
header_hash = SHA-256(header)        (all 96 bytes, exactly as stored)
```

The header has no tag of its own. It is authenticated indirectly: `wrapped_file_key` by its own
GCM tag, and every byte (including `plaintext_size`, `chunk_size`, `nonce_prefix` and the
reserved bytes) through `header_hash` in the associated data of every chunk. Changing any
header byte makes chunk 0 fail to authenticate, at the latest. In particular, re-wrapping a
file key under another master key (a new `key_id` and `wrapped_file_key`) invalidates every
chunk, so rotating to a new master key requires re-encrypting each file.

Annotated example: the header of the empty-file vector (`files[0]`):

```
45435331                                   magic "ECS1"
01                                         version 1
ae216c2ef5247a37                           key_id
00000020                                   chunk_size 32
8080808080808080                           nonce_prefix
c0c0c0c0c0c0c0c0c0c0c0c0                   wrap_iv
50b89c7464665157472a42f435dcd4ca
e2c6e2e97c978cd5203ff27e7b60ec21           encrypted file key
f7fe6f20c4614e99209d4679a2f00899           wrap tag
0000000000000000                           plaintext_size 0
000000                                     reserved
```

followed by the 16-byte tag of the single empty chunk, `404806b993e2447877eea2952199bc73`:
112 bytes in total.

## 4. Chunks

Let `P = plaintext_size` and `C = chunk_size`. The plaintext is split into

```
n = max(1, ceil(P / C))
```

chunks. Chunk `i` (for `0 <= i < n`) is plaintext bytes `[i*C, min((i+1)*C, P))`. Every chunk
except the last is exactly `C` bytes; the last is 1 to `C` bytes, or 0 bytes if and only if
`P = 0`.

**Empty file rule:** an empty file has exactly one chunk, with empty plaintext, marked last.
Its ciphertext is just a 16-byte tag, so an empty file is 96 + 16 = 112 bytes.

Each chunk is sealed with the file key:

```
is_last_i = 1 if i = n - 1, else 0
nonce_i   = nonce_prefix || u32be(i)                                (12 bytes)
aad_i     = header_hash || u32be(i) || u8(is_last_i)                (37 bytes)
sealed_i  = AES-256-GCM-Encrypt(file_key, nonce_i, aad_i, chunk_i)  (len(chunk_i) + 16 bytes)
```

The file is the header followed by the sealed chunks in index order, with no length prefixes,
separators or padding:

```
file = header || sealed_0 || sealed_1 || ... || sealed_{n-1}
```

The chunk index is a 32-bit counter, so a file has at most 2^32 chunks. Writers MUST NOT
produce a file with more (with the minimum chunk size of 16 that is 64 GiB; with the default
1 MiB, 4 PiB). The counter MUST NOT wrap. The reference implementation refuses such a file at
prepare time: `prepareFile` throws a format error, before any key work, when `plaintext_size`
and `chunk_size` imply more than 2^32 chunks, and so does `restoreFilePlan` for such a header. A decryptor MAY reject such a header up front;
the reference decryptor does not, and instead fails with a format error on reaching chunk
index 2^32, so nonces never wrap.

Why each piece is there:

- The index in the nonce gives every chunk of a file a distinct nonce.
- The index in the AAD (redundant with the nonce) and `is_last` stop reordering, duplication
  and truncation at a chunk boundary: a stream cut after chunk `k < n - 1` lacks a chunk
  sealed with `is_last = 1`, and a decryptor that knows `n` from the header notices anyway.
- `header_hash` in the AAD binds every chunk to this file's header, so chunks cannot be
  spliced between files that share a file key, and header fields cannot be altered.

### 4.1 Encrypting a range

Because `nonce_i` and `aad_i` depend only on the header and `i`, the sealed chunks
`[first, end)` can be produced independently of the others given `(file_key, header)`. The
output for a range is the header (only if `first = 0`) followed by `sealed_first .. sealed_{end-1}`.
Concatenating the outputs of consecutive ranges gives exactly the whole-file output. The
reference implementation persists `(header, file_key)` between ranges as a "file plan"; see
section 9.3 for the rule that makes this safe.

## 5. Size arithmetic

With `H = 96` (header length), `T = 16` (tag length), `P` the plaintext size and `C` the chunk
size:

```
chunk count:       n(P, C) = max(1, ceil(P / C))
ciphertext size:   S(P, C) = H + P + T * n(P, C)
offset of chunk i: O(i, C) = H + i * (C + T)
```

`S` is strictly increasing in `P` for fixed `C`, so it has an inverse. Given a ciphertext size
`S` and the chunk size `C`:

```
body = S - H                          (reject if body < T)
n    = max(1, ceil(body / (C + T)))
P    = body - T * n
valid iff P >= 0 and n(P, C) = n      (otherwise no plaintext size yields S)
```

Examples with `C = 32`: `S(0) = 112`, `S(1) = 113`, `S(32) = 144`, `S(33) = 161`,
`S(100) = 260` (chunks of 32, 32, 32, 4). With `C = 1024`: `S(5000) = 5176`. For `C = 32`, a
ciphertext of 111 bytes (shorter than a header plus one tag) corresponds to no plaintext size,
and neither does one of 145 = 96 + 32 + 16 + 1 bytes: too long for one chunk, too short for
two. In fact every size from 145 to 160 is invalid for `C = 32`, since `S(32) = 144` and
`S(33) = 161`.

Implementations MUST compute these with exact integer arithmetic (the reference
implementation rejects any intermediate result above 2^53 - 1).

## 6. Names

File and directory names are encrypted one path segment at a time, so the directory tree keeps
its shape (as in rclone's crypt). Name encryption is deterministic: the same segment under the
same master key, written to a storage with the same name limit, always produces the same stored
path segments (one segment, or the nested segments of the split form, section 6.6), which is what
lets incremental sync find a file again without an index.

### 6.1 Segment rules

A segment is a non-empty string of Unicode scalar values. Encryptors MUST reject the segments
`""`, `"."` and `".."`, any segment containing `/` (U+002F) or NUL (U+0000), and any string
that is not well-formed (for example, a lone UTF-16 surrogate).

**No Unicode normalization is applied.** A segment is encrypted as `utf8(segment)` exactly as
given. The NFC and NFD forms of `"é"` are different byte strings and therefore produce
different stored names, and each decrypts back to its own form. A leading U+FEFF is ordinary
content and is preserved.

### 6.2 Construction

```
pt     = utf8(segment)
siv    = HMAC-SHA-256(name_siv_key, pt)[0..12]                        (12 bytes)
sealed = AES-256-GCM-Encrypt(name_enc_key, siv, utf8("ecs/name/v1"), pt)   (len(pt) + 16)
stored = base32(siv || sealed)
```

The associated data is the 11 ASCII bytes `ecs/name/v1`. `name_siv_key` is the 32-byte HMAC
key of section 2.3, and is independent of `name_enc_key`.

`base32` is RFC 4648 section 6 base32 with the alphabet lowercased,
`abcdefghijklmnopqrstuvwxyz234567`, and **no padding**: the bytes are read as a big-endian bit
string, split into 5-bit groups from the left, and a final partial group is filled with zero
bits. A decoder MUST accept only the canonical encoding: characters from that alphabet only
(no uppercase, no `=`), a length that is not 1, 3 or 6 modulo 8, and zero fill bits (the
reference implementation decodes, re-encodes and compares).

Stored length, for a segment of `b` UTF-8 bytes:

```
len(stored) = ceil(8 * (12 + b + 16) / 5)
```

That is roughly `1.6 * b + 44.8`, rounded up. The decimal form is only an illustration;
implementations MUST compute the integer form above (for example
`(8 * (28 + b) + 4) div 5`), because floating-point evaluation can round wrongly.

For example, `report.pdf` (10 bytes) becomes a 61-character stored name.

A stored name of more than 142 characters (a segment of 61 bytes or more) also has a split form
of several nested segments, which a writer uses when the stored name is longer than the name
limit of the storage it writes to (section 6.6).

### 6.3 Decrypting a name

The input is a whole stored name, or the joined name of a group of the split form (section 6.6).

1. Decode the canonical base32 (format error otherwise). Reject fewer than 28 bytes.
2. Split into `siv = raw[0..12]` and `sealed = raw[12..]`.
3. `pt = AES-256-GCM-Decrypt(name_enc_key, siv, utf8("ecs/name/v1"), sealed)`; a tag failure
   (wrong key or tampering) is an integrity error.
4. Recompute `HMAC-SHA-256(name_siv_key, pt)[0..12]` and compare it with `siv`. A mismatch is
   an integrity error. This keeps the mapping one-to-one for the whole form: every name has
   exactly one valid whole stored form. A name whose stored name has more than 142 characters
   also has exactly one split form (section 6.6), so a reader can meet such a name in either
   form.
5. Decode `pt` as UTF-8 strictly: invalid UTF-8 is a format error, and a leading byte order
   mark is kept, not stripped.
6. **Reject a decrypted segment that is `""`, `"."` or `".."`, or that contains `/` or NUL**
   (format error). An authentic ciphertext of such a segment can only come from a buggy or
   malicious encryptor holding the key, but returning it would let a stored name escape its
   directory when joined into a local path.

### 6.4 Paths

A path is split on `/`. Empty segments (from a leading `/`, a trailing `/` or `//`) are kept
as empty strings and are not encrypted; every non-empty segment is encrypted independently and
the results are joined with `/`. So `/photos/2024/x.jpg` becomes `/<s1>/<s2>/<s3>`, and
`photos//x` keeps its empty middle segment. A writer with a name limit writes each stored name
longer than that limit in the split form, whose segments take the stored name's place in the
path (section 6.6).

Decryption groups the stored path first (section 6.6): the segments of each group are one
name, and every other segment is a name on its own. Each non-empty name is then mapped back
with section 6.3, and empty segments are kept; a rejected name fails the whole path.

Nothing ties a segment to its parent directory: the same segment name encrypts to the same
stored name in every directory.

### 6.5 What name encryption hides

Hidden: the content of each segment. Not hidden: the number of segments in each path and the
directory structure; which segments are equal (anywhere in the tree); the exact UTF-8 byte
length of each segment (from the stored length, in either form: the segments of a name in the
split form add up to its stored length and add nothing to what it shows); and file counts per
directory. When a job turns name encryption off, names are stored in the clear. Section 9 lists
everything the format leaves visible.

### 6.6 Long names: the split form

Storages limit the length of a name, most of them to 255 bytes, and a stored name (section 6.2)
is about 1.6 times as long as its segment. A stored name longer than the limit of the storage it
is written to is written in the **split form**: several nested segments of at most 143 bytes
each. The stored name is the same in both forms; only its layout in the path differs.

```
stored = the stored name of section 6.2            (S characters, all ASCII)
P      = 142                                       (characters of the stored name per piece)

whole form:  the one segment stored
split form (defined only when S > P):
  k        = ceil(S / P) - 1                        (k >= 1; as integers, (S - 1) div P)
  piece_i  = stored[i*P..(i+1)*P]   for 0 <= i < k              (P characters each)
  last     = stored[k*P..S]                                     (1 to P characters)
  segments = "0" || piece_0, "0" || piece_1, ..., "0" || piece_{k-1}, "1" || last
```

`stored[a..b]` is characters `a` (inclusive) to `b` (exclusive), as in the notation of section
1. `"0"` is U+0030 and `"1"` is U+0031; neither is in the base32 alphabet, so no whole stored name
starts with one. The segments are joined with `/` like any path segments: each `0` segment is a
folder that holds the next segment, and the `1` segment is the file or the folder that carries
the name. Every segment has at most 143 characters (bytes), and the name takes `S + 2k + 1` bytes
of path in `k + 1` segments.

**Which form a writer uses.** A writer has a name limit `T` for the storage it writes to, an
integer of at least 143, or none. It MUST write the split form exactly when `S > T`, and the
whole form otherwise; with no limit, every name is whole. In the reference application, `T` is
the name limit of the destination storage. `P` never depends on `T`: a segment of 143 bytes fits
the name limit of every storage the reference application writes to (255 bytes on most, about
250 on some, 143 on eCryptfs-backed shares), so a stored tree copied as it is to another storage
keeps its layout, and a change of `T` changes the form only of the names whose stored length lies
between the two limits. `P` is a constant of ECS1 version 1; a different piece length would be a
different format.

**Pieces, last pieces and groups.**

- A **piece** is a segment of exactly 143 characters: `0` followed by 142 characters of the
  base32 alphabet.
- A **last piece** is a segment of 2 to 143 characters: `1` followed by 1 to 142 characters of
  the alphabet.
- The **joined name** of a sequence of segments is each segment without its first character,
  concatenated in order.
- A **group** is one or more pieces directly followed by a last piece, whose joined name is
  canonical base32 (section 6.2) of at least 28 bytes: the shape test of section 6.3 step 1,
  which needs no key.

**Grouping a stored path.** A decoder reads the segments of a stored path left to right,
starting at the first, and repeats:

1. If the current segment is a piece, take the whole run of consecutive pieces that starts
   there. If the segment directly after the run is a last piece, and the joined name of the run
   and that last piece passes the shape test, those segments are one group: one name, whose
   stored name is their joined name. Continue after the last piece.
2. Otherwise (the current segment is not a piece; or the run reaches the end of the path, or is
   followed by any other segment, an empty one included; or the joined name fails the shape
   test), the current segment alone is a name on its own. Continue with the next segment, which
   may itself start a group.

When a run fails, only its first segment becomes a name on its own, and grouping is tried again
from the next segment, so a group can start at a later piece of a run that failed. For example,
a stray piece directly in front of a group, whose run with the group fails the shape test, gives
two names: the stray piece, then the group (the grouping case `stray-piece-then-group` of
section 8). An empty segment stays an
empty name and is not decrypted (section 6.4); every other name is opened by section 6.3, a
group by its joined name.

Rules for decoders:

- A decoder MUST group exactly as above, so that every decoder finds the same names in a path.
- A decoder MUST treat a `0` segment as a piece only when it has the exact piece shape, and MUST
  NOT treat a segment of fewer than 64 characters as a piece. The floor of 64 holds for any
  revision of this format: no piece is ever shorter. A `0…` or `1…` segment outside a group is an
  ordinary segment: `01-archive/photos`, `0-inbox/.ecs-versions` and `1-docs` are three ordinary
  paths.
- Where every name of a path must be an encrypted name (decrypting a stored path), a `0…` or
  `1…` segment outside a group fails section 6.3 step 1, since its first character is not in the
  alphabet: a format error. That covers pieces not followed by a last piece, a last piece with no
  piece before it, a `0` segment of another length, a marker alone, and pieces and a last piece
  whose joined name is not canonical.
- A reader that only shows stored paths (a listing) MAY show such a segment as it is stored.
- A group whose joined name fails the tag or the SIV check (section 6.3 steps 3 and 4) is an
  integrity error, as for a whole name: for example a changed piece, or two pieces exchanged.
- A decoder MUST accept a group whatever its `S` (from 143 up), and a whole name whatever its
  length: `T` belongs to the storage the writer used and is recorded nowhere.

**Not part of a name.** The rules above apply to the stored path of a file or folder that
carries a name. An **empty piece folder** is a piece folder that holds no file and no folder
other than empty piece folders (so one that holds nothing at all is one, and so is a chain of
them). An empty piece folder carries no name: a reader that walks a storage (a listing, a
restore) ignores it and does not decrypt its path, so an empty piece folder left behind, for
example by an interrupted upload or a deletion, is never an error. Anything else the reader
finds inside a piece folder is handled as the reader handles it anywhere else.

**Two forms, one name.** A name whose stored name has more than 142 characters has exactly two
valid stored forms, whole and split; any other name has exactly one. Which form is present says
only which storage the name was written to. Both can be present side by side (for example, a
backup copied to a storage of another type and then continued there): they are two stored paths
of one name. A reader that writes plain files MUST NOT let one silently replace the other
(section 9.2).

**What is authenticated.** The joined name is authenticated exactly as a whole stored name. The
form is not: someone who can write to the storage can store a name in its other form, or in both
(section 9.2). Name lengths stay visible as in sections 6.5 and 9.1; the piece folders show
nothing more.

**Example.** The 132-byte segment of the long-name vectors (section 8) has a stored name of
`S = ceil(8 * (12 + 132 + 16) / 5) = 256` characters. Written with `T = 255`, it takes the split
form with `k = 1`: the segment `0` followed by characters 0 to 141 of the stored name (143
characters), then the segment `1` followed by characters 142 to 255 (115 characters), 259 bytes
of path in two segments. With the same `T`, a 131-byte segment has `S = 255` and is written
whole. More lengths, all with `T = 255`; a last piece is counted as a segment, its marker
included, with the characters of the stored name it holds in brackets:

| Segment bytes | `S` | Form                                                    |
| ------------- | --- | ------------------------------------------------------- |
| 131           | 255 | whole                                                   |
| 132           | 256 | 1 piece and a last piece of 115 characters (114)        |
| 149           | 284 | 1 piece and a last piece of 143 characters (142)        |
| 150           | 285 | 2 pieces and a last piece of 2 characters (1)           |
| 255           | 453 | 3 pieces and a last piece of 28 characters (27)         |

## 7. Decryption rules

An independent decryptor MUST follow these rules. The reference implementation's error classes
are given in brackets: `FormatError` (malformed input), `KeyError` (wrong master key),
`IntegrityError` (authentication failure, truncation, extra data).

1. **Header first.** Read exactly 96 bytes and decode them per section 3. A stream that ends
   before 96 bytes is truncated [IntegrityError]; a malformed header, including a chunk size
   above 4,194,304, is [FormatError].
2. **Key id check before anything else is attempted or output.** If the header's `key_id`
   differs from `SHA-256(M)[0..8]` of the decryptor's key, stop with an error that names both
   fingerprints [KeyError]. This turns "wrong key" into a clear message instead of a generic
   authentication failure.
3. **Unwrap the file key** (section 2.4). A tag failure is [IntegrityError].
4. **Derive the chunk layout from the header, not from the input.** Compute `n` and each
   chunk's expected length from `plaintext_size` and `chunk_size` (section 5). Decrypt chunk
   `i` with nonce index `i` and `is_last = 1` exactly when `i = n - 1`. A decryptor MUST NOT
   infer `is_last` from reaching the end of the input.
5. **No plaintext from a failed chunk.** Verify each chunk's tag before releasing any of that
   chunk's plaintext. Any tag failure is fatal for the whole file [IntegrityError]; do not skip
   the chunk and continue.
6. **Truncation is an error.** If the input ends before all `n` chunks have been read in full
   (including inside the header or inside any chunk, or exactly on a chunk boundary), fail
   [IntegrityError]. Never report success with a shorter plaintext.
7. **Trailing data is an error.** Any byte after the end of chunk `n - 1` fails the file
   [IntegrityError].
8. **Reordering, duplication and splicing** need no extra check: they make a tag fail under
   rules 4 and 5.
9. **Output is provisional until the end.** Plaintext of verified chunks may be streamed out
   before the whole file has been checked, but rules 6 and 7 can still fail afterwards (for
   example, the last chunk verifies and then a trailing byte arrives). Consumers MUST NOT treat
   the output as valid until decryption has completed successfully; write to a temporary
   location and move it into place only on success. In the reference implementation that
   moment is when `createDecryptStream(...).done` resolves.

Name decryption rules are in sections 6.3 and 6.6.

## 8. Test vectors

File: [`packages/crypto/vectors/ecs1-vectors.json`](../packages/crypto/vectors/ecs1-vectors.json).

Inputs are fixed so the vectors are reproducible:

- master key `M` = bytes `01 02 03 .. 20` (base64 `AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=`);
- for file entry `i` (0-based): `file_key` = 32 bytes of `0x40 + i`, `nonce_prefix` = 8 bytes
  of `0x80 + i`, `wrap_iv` = 12 bytes of `0xC0 + i`;
- plaintext byte `j` is `j mod 256`.

Fields:

| Field                            | Meaning                                                                         |
| -------------------------------- | ------------------------------------------------------------------------------- |
| `format`                         | `"ECS1"`                                                                        |
| `generated_by`                   | the name and version of the library that generated the file, fixed once the file is committed: `@edgecrypt/crypto 0.1.0` in `ecs1-vectors.json` and the negative file, `@storagerelay/crypto 0.1.0` in the long-name file |
| `master_key_b64`                 | `M`, base64                                                                     |
| `fingerprint`                    | hex of the key id                                                               |
| `subkeys.fingerprint`            | same as `fingerprint`                                                           |
| `subkeys.name_siv_hmac_of_test`  | hex of `HMAC-SHA-256(name_siv_key, utf8("test"))`, pins HKDF salt/info and the 32-byte HMAC key |
| `subkeys.file_key_wrap_of_zero`  | hex of the 60-byte wrap (section 2.4) of 32 zero bytes with a 12-byte zero iv   |
| `files[]`                        | `name`, `chunk_size`, `plaintext_hex`, `file_key_hex`, `nonce_prefix_hex`, `wrap_iv_hex`, `ciphertext_hex` (the whole file, header included) |
| `names[]`                        | `plaintext` (a segment) and `stored` (its encrypted form)                      |

File entries cover plaintext sizes 0, 1, 31, 32, 33 and 100 bytes at chunk size 32 (empty
file, single partial chunk, exact chunk, one byte over, several chunks with a short last chunk)
and 5,000 bytes at chunk size 1,024. Name entries are `report.pdf`, `résumé.docx` (NFC),
`日本語 ファイル.txt` and `🚀`.

An implementation passes if, for every file entry, encrypting `plaintext_hex` with the given
key material reproduces `ciphertext_hex` byte for byte and decrypting `ciphertext_hex` with `M`
gives `plaintext_hex`; and for every name entry, encryption gives `stored` and decryption gives
`plaintext`. `packages/crypto/test/vectors.test.ts` checks this for the reference
implementation, and additionally re-derives every vector from raw WebCrypto calls following
this document, without using the library.

### Negative vectors

File: [`packages/crypto/vectors/ecs1-negative-vectors.json`](../packages/crypto/vectors/ecs1-negative-vectors.json).
Each entry is one mutation of a positive entry above, under the same master key `M` unless the
entry says otherwise.

| Field                    | Meaning                                                                      |
| ------------------------ | ---------------------------------------------------------------------------- |
| `format`, `generated_by`, `master_key_b64` | as in the positive file                                    |
| `files[].name`           | the case                                                                     |
| `files[].base`           | the `name` of the positive file entry it was made from                       |
| `files[].mutation`       | what was changed, in words                                                   |
| `files[].master_key_b64` | present only on `wrong-master-key`: the key to open it with (bytes `02 03 .. 21`) |
| `files[].ciphertext_hex` | the input to decrypt (it may be empty)                                       |
| `files[].error`          | the class section 7 requires: `format`, `integrity` or `key`                 |
| `names[].name`, `names[].stored`, `names[].error` | a stored name to decrypt and the class section 6.3 requires (`format` or `integrity`) |

File cases (base `100-bytes-chunk-32` unless noted; offsets from sections 3 and 4):
`bad-magic` and `unsupported-version` (format); `empty-input` and `truncated-header` (the
input ends inside the header: integrity); `header-chunk-size-changed`,
`header-plaintext-size-changed` and `nonce-prefix-bit-flip` (a header byte changed, so chunk 0
fails: integrity); `wrapped-key-bit-flip` (integrity); `wrong-master-key` (key);
`chunk-0-bit-flip`, `last-tag-bit-flip` and `chunks-0-and-1-swapped` (integrity);
`last-chunk-dropped`, `last-byte-dropped` and `trailing-byte` (integrity); and, on base
`0-bytes-chunk-32`, `empty-file-tag-bit-flip` and `empty-file-chunk-dropped` (integrity).
Name cases, made from `report.pdf`'s stored form: `tampered` (its last character replaced by
another alphabet character that keeps the encoding canonical, so the tag fails: integrity),
`bad-alphabet` (its last character replaced by `1`: format) and `too-short` (cut to 16
characters, 10 bytes, fewer than the 12-byte SIV: format).

An implementation passes if it rejects every entry; it MUST NOT release the plaintext of a
chunk that fails. Matching the error classes is how the reference implementation is checked
(`packages/crypto/test/vectors.test.ts`); an independent implementation needs only to reject.

### Long-name vectors

File: [`packages/crypto/vectors/ecs1-long-name-vectors.json`](../packages/crypto/vectors/ecs1-long-name-vectors.json).
The split form of section 6.6, under the same master key `M`. Plaintexts follow two rules: an
ASCII segment of `n` bytes has byte `j` equal to `0x61 + (j mod 26)` (`abc…zabc…`), and the CJK
segment of 85 characters has character `j` equal to U+4E00 + `j` (3 UTF-8 bytes each, 255 bytes).

| Field                    | Meaning                                                                      |
| ------------------------ | ---------------------------------------------------------------------------- |
| `format`, `generated_by`, `master_key_b64` | as in the positive file                                    |
| `names[].plaintext`      | a segment                                                                    |
| `names[].split_over`     | the writer's name limit `T` (section 6.6), or `null` for none                |
| `names[].stored_whole`   | the segment's stored name (section 6.2)                                      |
| `names[].stored`         | what the writer writes: the whole form, or the split form with its segments joined by `/` |
| `paths[].plaintext`, `paths[].split_over`, `paths[].stored` | a path, `T`, and the stored path (sections 6.4 and 6.6) |
| `grouping[].name`, `grouping[].path`, `grouping[].names` | a case, a stored path, and the names grouping gives (section 6.6), left to right, a group's segments joined by `/`; no key is needed |
| `rejected[].name`, `rejected[].stored`, `rejected[].error` | a stored path to decrypt and the class sections 6.3 and 6.6 require (`format` or `integrity`) |

Name entries, as segment bytes at `T`: ASCII 131 at 255 (whole), 132 at 255, 149 at 255 (a last
piece of 143 characters, 142 of the stored name), 150 at 255 (a last piece of 2 characters, 1 of
the stored name) and 255 at 255; the CJK
segment at 255; ASCII 300 at 255 and at 400 (the same four segments), at 1,000 and with no limit
(both whole); and ASCII 598 at 1,000 (eight segments). The path entry is `/photos/`, the
150-byte ASCII segment and the 255-byte ASCII segment, at 255: a short folder, a long folder and a
long file.

Grouping cases: `group` (`a/<group>/b`, three names); `stray-piece-then-group` (the first piece of
the 300-byte name in front of the 255-byte name's group: the run's joined name has 595
characters, a length no base32 string has, so the stray piece is a name on its own and the group
starts at the next segment); `plain-zero-folder` (`01-archive/photos`),
`plain-zero-folder-versions` (`0-inbox/.ecs-versions`), `plain-one-folder` (`1-docs`) and
`short-zero-folder` (`0abc/1def`); `below-floor`, `at-floor-not-piece` and `zero-segment-of-100`
(a `0` segment of 63, 64 or 100 characters, the marker included, then a last piece, whose joined
name is a 141-character stored name, canonical: two names, since the `0` segment is not a piece;
`below-floor` is below the floor of 64); `pieces-without-last` (the 255-byte name's pieces
alone); `lone-last-piece` (`a/` and that name's last piece); `not-canonical` (a piece, `0` and
142 `a` characters, then `17`: the joined name has non-zero fill bits);
and `empty-between` (the pieces, an empty segment, the last piece). Each case other than the
first two gives one name per segment.

Rejected cases, made from the 132-byte and the 255-byte entries at 255: `open-group` (the
255-byte name's pieces without the last piece), `lone-last` (the 132-byte name's last piece
alone), `short-piece` (the 132-byte stored name split after 141 characters instead of 142),
`piece-not-alphabet` (the 132-byte name's piece with its first character after the marker
replaced by `Q`) and `not-canonical` (the 255-byte stored name with its one fill bit set, then
split) are format errors; `tampered-piece` (character 10 of the 255-byte name's second piece
replaced by the next alphabet character) and `swapped-pieces` (its first two pieces exchanged)
are integrity errors.

An implementation passes if, for every `names` and `paths` entry, encrypting `plaintext` with
the limit `split_over` gives `stored` (and `stored_whole` is the segment's stored name), and
decrypting `stored` gives `plaintext`; if grouping every `grouping` path gives its `names`; and
if it rejects every `rejected` entry. `packages/crypto/test/vectors.test.ts` checks this for the
reference implementation, and re-derives every entry from raw WebCrypto calls and the text of
section 6.6, without the library's name functions.

**Regenerating.** `packages/crypto/scripts/gen-vectors.mjs` builds the three files from the
built library's public API. `npm run gen-vectors` (from the repository root) checks that the
three committed files match it byte for byte, and exits 1 naming the file that differs.
`npm run gen-vectors -- --write` rewrites the negative file and writes the long-name file only
when it is absent; it refuses (writing nothing) if the positive vectors, or a committed
long-name file, differ from what it built. The positive and the long-name files are frozen: the
test suite also runs the generator on the library source and compares all three files.

**The committed vectors are normative for ECS1 version 1 and are never regenerated with
different content.** If a code change makes the generator produce different output, that
change is a format change: it requires a new `version` value in the header (and a new vector
file for it), while the version 1 vectors stay in the repository so that old backups remain
readable.

## 9. Security notes

### 9.1 What is hidden and what is not

Hidden from the storage provider and anyone else without the master key: file contents, and
file and directory names (when name encryption is on).

Not hidden:

- **Exact file sizes.** `plaintext_size` is in the clear in the header, and is also derivable
  from the ciphertext size (section 5).
- **Chunk size** and the **key id**. The key id links every file encrypted under the same master
  key; it is a 64-bit truncated SHA-256 of the master key and does not help recover it,
  provided `M` is 32 uniformly random bytes; a key derived from a password or phrase can be
  guessed offline from any file header.
- **Directory structure and file count**: path depth, the number of entries per directory, and
  which entries share a name (equal segments encrypt to equal stored names in every directory).
- **Name lengths**: the UTF-8 byte length of each segment follows exactly from its stored length,
  in either form (section 6.6); the piece folders of the split form show nothing more.
- **Timestamps and access patterns.** The format stores no timestamps, but the provider sees
  object creation and modification times, and when and how often objects are read or written.
- That the data is ECS1 (the magic bytes).

### 9.2 What the format does not bind

Within a file, chunks cannot be removed, reordered, duplicated, truncated, extended or
altered without detection. Across files, ECS1 provides no binding: someone who can write to
the storage can swap two files' ciphertexts, replace a file with an older version of itself
(rollback), delete files, or move and rename stored names between directories, and each object
still decrypts. Likewise, the form of a long name (section 6.6) is not authenticated: someone who
can write to the storage can store a name in its other form, or in both forms, and each still
decrypts to the same name. That gives them nothing the moves and renames above do not. A reader
that writes plain files (a restore, a decrypting copy) meets both forms of one name as two stored
paths with the same plain path, and MUST NOT let one silently replace the other. Detecting any
of this requires an authenticated manifest, which is not part of ECS1 version 1.

### 9.3 Nonce uniqueness for file contents, and the nonce-reuse rule

Each file has a fresh random 256-bit key, so nonces only need to be unique within one file;
the chunk counter guarantees that, and the random nonce prefix is defence in depth. A
`(file_key, nonce_prefix)` pair MUST NOT be used to seal two different plaintexts under the
same chunk index: AES-GCM nonce reuse reveals the XOR of the two plaintexts and lets an
attacker recover the GHASH key and forge chunks for that file.

This matters for resumable encryption (section 4.1). Re-encrypting a chunk with the same file
key and header gives byte-identical output for byte-identical plaintext, which is what makes a
retried part safe. **A persisted plan may re-encrypt a chunk index only if the plaintext is
byte-identical to the first attempt.** If the source may have changed (it exposes no
still-matching validator that the source checks atomically with the read, or there is any
doubt), the encryptor MUST discard the plan, abort the partial upload and start the file again
with a fresh file key and nonce prefix. Such a validator is, for example, an S3 ETag that is a
content MD5, sent as `If-Match` and compared with the response's ETag. A validator checked in a
separate request before the read does not prove that the bytes read are the bytes it describes. The explicit key-material options of the
reference implementation exist only for test vectors, for the same reason.

### 9.4 Wrap iv bound

All file keys under one master key are wrapped with the same `file_key_wrap_key` and a random
96-bit iv. Following NIST SP 800-38D section 8.3, a key used with random 96-bit ivs should
see at most 2^32 encryptions, so at most about 2^32 files should be written under one master
key. An iv collision would reveal the XOR of two file keys.

### 9.5 Deterministic names and nonce reuse

Name encryption reuses a GCM nonce by design: the nonce is `siv`, a PRF (HMAC-SHA-256 under an
independent key) of the plaintext. Two encryptions of the same segment use the same nonce with
the same plaintext and produce identical output, which reveals only that the names are equal;
that equality leak is the intended trade-off for sync without an index.

Two different segments get the same nonce only if their 96-bit truncated HMACs collide. By the
birthday bound that happens with probability about `q^2 / 2^97` for `q` distinct names (about
2^-37 for a billion names). A collision would be a real GCM nonce reuse with different
plaintexts: it would reveal the XOR of those two names and allow forging stored names. It
would not affect file contents, which use unrelated keys. This is a synthetic-IV construction
in the spirit of RFC 5297 with GCM as the encryption layer; it is not AES-GCM-SIV (RFC 8452).

### 9.6 Other notes

- AES-GCM is not key-committing. The format does not rely on key commitment: a decryptor uses
  one master key, and the file key is authenticated by the wrap under it.
- Compromise of the master key exposes every file and name encrypted under it, past and
  future; there is no forward secrecy. Compromise of one file key exposes one file.
- A wrong `key_id` in a tampered header causes a `KeyError` rather than an `IntegrityError`.
  That is a denial of service only; it releases no plaintext.
- The app's file plan (section 4.1) is not part of the format: while a multipart upload is open,
  the Worker keeps it in its own D1 database (`run_items.session_sealed`), sealed under a key
  derived from `APP_SECRET`, with the header, the file key and the source snapshot inside the
  seal. Beside the seal, in clear, are only what the next run needs to abort the upload when the
  seal cannot be opened, and two numbers: the upload handle, the bytes the item has counted so
  far, and the part size in whole MiB. For Google Drive and OneDrive the handle in clear is only
  its kind and the destination path as stored (their upload URL stays inside the seal); for S3 it
  adds the upload id and the full object key the upload began under, the remote's root prefix
  included; for SFTP it adds the temporary file's path and the part and file sizes; for Dropbox
  it adds the upload session id, the file and part sizes, and the revision of the file the upload
  replaces (empty when there was none); for pCloud it adds the upload id and the file and part
  sizes. No endpoint, bucket, credential or key material is in
  clear there. With encrypted names the paths and key hold encrypted names, but the root prefix
  is in plain form. The column is cleared when the file is recorded or fails.

## 10. Names kept from before the rename

The project was called edgecrypt-sync until November 2026, during its development, and "ECS"
is short for that name. The names below keep the project's former name, edgecrypt-sync, or its
short form.

The first four rows are part of ECS1: the magic, the HKDF salt and info strings, and the
additional authenticated data. Changing any of them would make existing backups
undecryptable. An implementation of ECS1 MUST use these values exactly.

The other rows are not part of ECS1, but they are fixed too: changing the app's own key
derivation would make its stored credentials and in-progress upload sessions unreadable, backups
hold the app's file names, scripts set the offline tool's environment variable, and settings
files may carry either format id.

| Name | Where it is used |
| --- | --- |
| `ECS1` | The magic at the start of every encrypted file, and the format's name. |
| `edgecrypt-sync/v1` | The HKDF salt of the three subkeys (section 2.3). |
| `ecs/v1/file-key-wrap`, `ecs/v1/name-enc`, `ecs/v1/name-siv` | The HKDF info strings (section 2.3). |
| `ecs/v1/file-key`, `ecs/name/v1` | Additional authenticated data of the wrapped file key (section 2.4) and of names (section 6.2). |
| `.ecs-tmp-…`, `.ecs-versions` | Names the app writes at a destination: a temporary upload, and the folder of previous versions. Not part of ECS1, but existing backups hold them and the app and the offline tool know them by these names. |
| `edgecrypt-sync/app/v1`, `ecs/app/v1/credentials`, `ecs/app/v1/run-item-sessions` | The app's own key derivation, from `APP_SECRET`, for the credentials and the in-progress upload sessions it stores (section 9.6). Not part of ECS1. |
| `@edgecrypt/crypto 0.1.0` | The `generated_by` field of the test vectors (section 8): the library's name when the normative file was produced. |
| `ECS_MASTER_KEY` | The environment variable the offline tool reads the key from. |
| `edgecrypt-sync-settings` | A second format id of a settings file: the app imports a file with either id, and writes `storagerelay-settings`. |
