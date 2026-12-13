import type { Relays } from "peer-file-send/p2p/config.js";

/** The Trystero application ID: peer-file-send and peerjet rooms never meet, even with the same code. */
export const app = "github.com/dvolgyes/peerjet";

/** The largest control message that a peer may send, in bytes. */
export const limit = 8192;

/** How a session reaches the other peers. */
export interface Net {
  readonly relays: Relays;
  readonly stun: readonly string[];
  readonly polyfill?: typeof RTCPeerConnection;
}
