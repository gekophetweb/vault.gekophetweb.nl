const TWO_32 = 2 ** 32;

/** Uniform random integer in [0, maxExclusive), via rejection sampling (no modulo bias). */
export function randomInt(maxExclusive: number): number {
  if (!Number.isInteger(maxExclusive) || maxExclusive < 1 || maxExclusive > TWO_32) {
    throw new RangeError("maxExclusive must be an integer in 1..2^32");
  }
  const limit = TWO_32 - (TWO_32 % maxExclusive);
  for (;;) {
    const x = globalThis.crypto.getRandomValues(new Uint32Array(1))[0]!;
    if (x < limit) return x % maxExclusive;
  }
}
