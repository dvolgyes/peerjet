/** A limit of files in each minute, for a station that prints with no operator. */
export class Pace {
  readonly #times: number[] = [];
  readonly per: number;
  readonly span: number;

  constructor(per: number, span = 60_000) {
    this.per = per;
    this.span = span;
  }

  /** True, and the file counts, when fewer than `per` files were taken in the span before `now`. */
  take(now: number): boolean {
    while (this.#times.length > 0 && (this.#times[0] ?? 0) <= now - this.span)
      this.#times.shift();
    if (this.#times.length >= this.per) return false;
    this.#times.push(now);
    return true;
  }
}
