# ADR 0002: The station code is derived from the station key

## Context

A peerjet station shares one code with all of its senders. The code selects the room and is its Trystero password, as in
peer-file-send ADR 0002. In peer-file-send only two peers know a code. In peerjet many senders know it, and senders do
not trust each other. A sender with the code can join the room and announce itself as the station, and other senders
cannot tell the two apart. A fake station would receive their documents.

Trystero 0.27 gives each peer a user identity: an ECDSA P-256 key pair. The `userId` is a SHA-256 digest of the public
key with a domain tag, in 22 base62 characters (`identity.mjs`). Before a peer joins, the identity handshake signs a
transcript with the endpoint key and the user key (`handshake.mjs`). The transcript holds the room ID, both peer IDs,
both nonces, both DTLS fingerprints and both user IDs. `onPeerJoin` fires only after this check, with the verified
`userId` (`room.mjs`, `onPeerIdentityVerified`, phase `direct-active`). The DTLS fingerprints bind the proof to the
connection, so a fake station cannot pass a real station's proof on to a sender.

Checks on 2026-12-13:

- `exportUserIdentity` gives a string of 214 printable ASCII characters (prefix `trystero_uk_`). A key exported in Node
  22 imports in Chromium 160 and Firefox 162 with the same `userId`.
- A P-256 key made from a bare 32-byte scalar (PKCS#8 without the public point) imports in Node and Chromium, but
  Firefox 162 refuses it. A key derived from recovery words would therefore need elliptic-curve arithmetic of our own or
  a new library.

The owner chose a key-bound code (question 15/A). The owner keeps a long-lived key in a password manager, so a password
field that takes the key is enough.

## Decision

- The station key is the station's Trystero user identity. A new station makes one with `createUserIdentity`. The key is
  moved only as the `exportUserIdentity` string and read only with `importUserIdentity`.
- The station code is the first 64 or 128 bits of SHA-256 over `peerjet station code v1:` and the `userId`, in the pfs
  Crockford form. The word form is the first 8 base-1662 digits, least significant first, of the first 128 bits of the
  same digest, as words of the pfs list (the 1662 BIP39 words that pfs keeps): about 85.6 bits. The room ID and the
  Trystero password come from the code as in pfs (`roomName`, or `fromPhrase` for words). Correction (increment 5): this
  ADR first said 88 bits and 8 BIP39 words; the pfs list has 1662 words, not 2048.
- A sender treats only a peer whose verified `userId` gives the sender's code as the station. The sender sends nothing
  to any other peer: no `hello`, no token and no file. If two peers give the code, the sender stops and says why.
- The station warns its operator when another peer announces the station role.
- Ephemeral mode (decision 11): the key exists only in memory and is lost when the page closes.
- Kept mode (decisions 11 and 12): the page shows the key in a password field with the station name as the user name, so
  a password manager can save it and fill it again. The address keeps `#station=CODE`. On load, the page asks for the
  key of that code and uses it only if the key gives the code. The key is never in the address.
- The CLI station reads the key from a file (`--key FILE`, refused if other users can read it) and can write a new key
  file. A key never goes in an argument, because other local users can read the process list.

## Consequences

- A sender who knows the code cannot pose as the station without breaking the code: for a 64-bit code, a matching key
  costs about 2^64 key generations; for the words, about 2^85.6; for a 128-bit code, 2^128. The plan recommends 128 bits
  or words for a kept code.
- Anyone with the key is the station. The key is a secret of the operator, and the code is not.
- The key-to-code derivation is our own cryptographic code, small but security-relevant. It needs specialist review
  before a release, as do the code sizes. The handshake and the key format are Trystero's.
- Senders see a station only after the Trystero handshake, which adds signatures and one round trip per connection.
  peer-file-send already runs this handshake with `identity: "none"`, which makes an ephemeral identity.
- The pfs room must accept an identity option and report the verified `userId` with each join.
- A lost key cannot be recovered; the operator makes a new station and shares the new code.

## Alternatives Considered

- **Trust every code holder and detect a second station.** Simple, but a fake station that connects first still gets
  files. Owner option 15/B, not chosen.
- **Recovery words that derive the key.** Recreates a station from words alone, but Firefox refuses a bare scalar, so
  this needs our own curve arithmetic or a new dependency, and adds a key derivation to review. A password manager holds
  the exported key just as well.
- **A signed challenge of our own in `hello`.** Without the DTLS fingerprints, a fake station can relay the challenge to
  the real station and pass on its answer. Trystero's handshake already binds the fingerprints.
- **Trystero's self-certifying room ID with the roles plugin.** It binds a room to an admin `userId`, but it brings the
  roles plugin and its certificates, which peerjet does not need for one check.
