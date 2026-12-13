/**
 * Station protocol v1: control messages between a print station and its senders (`PLAN.md`).
 * Each validator returns a new object with only the known fields, or `undefined`.
 * The file bytes travel on the peer-file-send data channel, which has its own messages.
 */

export const version = 1;

export const limits = {
  /** Longest file name, in UTF-16 code units. */
  name: 255,
  /** Longest station or sender display name. */
  label: 64,
  reason: 200,
} as const;

const kinds = ["pdf", "jpeg", "png"] as const;
export type Kind = (typeof kinds)[number];

const outcomes = ["printed", "declined", "failed"] as const;
export type Outcome = (typeof outcomes)[number];

type Hello =
  | {
      readonly type: "hello";
      readonly version: number;
      readonly role: "station";
      readonly name?: string;
    }
  | {
      readonly type: "hello";
      readonly version: number;
      readonly role: "sender";
      readonly token: string;
      readonly name?: string;
    };

/** `file` is a number that the sender picks and never reuses for another file. */
export type Offer = {
  readonly type: "offer";
  readonly file: number;
  readonly name: string;
  readonly bytes: number;
  readonly kind: Kind;
};

type Result = {
  readonly type: "result";
  readonly file: number;
  readonly outcome: Outcome;
  readonly reason?: string;
};

export type Control =
  | Hello
  | Offer
  | Result
  | { readonly type: "accept" | "held" | "cancel"; readonly file: number }
  | { readonly type: "refuse"; readonly file: number; readonly reason: string }
  | { readonly type: "busy" };

/** A new sender token: 16 bytes from the platform CSPRNG in base64url. */
export function token(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

type Fields = Readonly<Record<string, unknown>>;

function isFields(value: unknown): value is Fields {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function text(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max;
}

function isToken(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{22}$/.test(value);
}

function member<T extends string>(
  list: readonly T[],
  value: unknown,
): value is T {
  return list.some((x) => x === value);
}

function hello(m: Fields): Hello | undefined {
  const { version: v, role, name, token: t } = m;
  if (!count(v)) return undefined;
  if (name !== undefined && !text(name, limits.label)) return undefined;
  const label = name === undefined ? {} : { name };
  if (role === "station" && t === undefined)
    return { type: "hello", version: v, role, ...label };
  if (role === "sender" && isToken(t))
    return { type: "hello", version: v, role, token: t, ...label };
  return undefined;
}

function offer(m: Fields): Offer | undefined {
  const { file, name, bytes, kind } = m;
  return count(file) &&
    text(name, limits.name) &&
    count(bytes) &&
    member(kinds, kind)
    ? { type: "offer", file, name, bytes, kind }
    : undefined;
}

function result(m: Fields): Result | undefined {
  const { file, outcome, reason } = m;
  if (!count(file) || !member(outcomes, outcome)) return undefined;
  if (reason === undefined) return { type: "result", file, outcome };
  return text(reason, limits.reason)
    ? { type: "result", file, outcome, reason }
    : undefined;
}

export function control(value: unknown): Control | undefined {
  if (!isFields(value)) return undefined;
  const m = value;
  switch (m.type) {
    case "hello":
      return hello(m);
    case "offer":
      return offer(m);
    case "result":
      return result(m);
    case "accept":
    case "held":
    case "cancel":
      return count(m.file) ? { type: m.type, file: m.file } : undefined;
    case "refuse":
      return count(m.file) && text(m.reason, limits.reason)
        ? { type: "refuse", file: m.file, reason: m.reason }
        : undefined;
    case "busy":
      return { type: "busy" };
    default:
      return undefined;
  }
}
