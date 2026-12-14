import type { Options } from "peer-file-send/p2p/room.js";

/** The Trystero application ID: peer-file-send and peerjet rooms never meet, even with the same code. */
export const app = "github.com/dvolgyes/peerjet";

/** The largest control message that a peer may send, in bytes. */
export const limit = 8192;

/** How a session reaches the other peers. */
export type Net = Pick<Options, "relays" | "stun" | "polyfill">;
