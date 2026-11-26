export type StrengthLabel = "weak" | "fair" | "strong" | "very strong";

const SYMBOLS = new Set("!@#$%^&*()-_=+[]{};:,.?/~");

export function estimateStrength(pw: string): { bits: number; label: StrengthLabel } {
  const chars = [...pw];
  if (chars.length === 0) return { bits: 0, label: "weak" };
  let lower = false;
  let upper = false;
  let digit = false;
  let symbol = false;
  let other = false;
  for (const c of chars) {
    if (c >= "a" && c <= "z") lower = true;
    else if (c >= "A" && c <= "Z") upper = true;
    else if (c >= "0" && c <= "9") digit = true;
    else if (SYMBOLS.has(c)) symbol = true;
    else other = true;
  }
  const pool = (lower ? 26 : 0) + (upper ? 26 : 0) + (digit ? 10 : 0) + (symbol ? 25 : 0) + (other ? 33 : 0);
  const bits = chars.length * Math.log2(pool);
  const label: StrengthLabel = bits < 40 ? "weak" : bits < 60 ? "fair" : bits < 80 ? "strong" : "very strong";
  return { bits, label };
}
