import { describe, expect, it } from "vitest";
import vectors from "../test-vectors/totp.json";
import {
  ItemPayloadSchema,
  TotpConfigSchema,
  TotpSecretError,
  base32Decode,
  base32Encode,
  generateTotp,
  hotp,
  normalizeBase32,
  parseOtpauthUri,
  parseTotpInput,
  secondsRemaining,
  toOtpauthUri,
  utf8,
  type TotpConfig,
} from "../src/index.js";

const SEED1 = vectors.rfc6238.seedSha1;
const SEED256 = vectors.rfc6238.seedSha256;
const SEED512 = vectors.rfc6238.seedSha512;

function cfg(seed: string, algorithm: TotpConfig["algorithm"]): TotpConfig {
  return { secret: base32Encode(utf8(seed)), algorithm, digits: 8, period: 30 };
}

describe("RFC 6238 vectors", () => {
  for (const { t, sha1, sha256, sha512 } of vectors.rfc6238.cases) {
    it(`t=${t}`, async () => {
      expect(await generateTotp(cfg(SEED1, "SHA1"), t * 1000)).toBe(sha1);
      expect(await generateTotp(cfg(SEED256, "SHA256"), t * 1000)).toBe(sha256);
      expect(await generateTotp(cfg(SEED512, "SHA512"), t * 1000)).toBe(sha512);
    });
  }
});

describe("hotp", () => {
  it("matches RFC 4226 counters 0-2", async () => {
    const key = utf8(vectors.rfc4226.seed);
    for (const [counter, code] of vectors.rfc4226.codes.entries()) {
      expect(await hotp(key, BigInt(counter), "SHA1", vectors.rfc4226.digits)).toBe(code);
    }
  });
});

describe("base32", () => {
  it("normalizes", () => {
    expect(normalizeBase32("jbsw y3dp-ehpk 3pxp==")).toBe("JBSWY3DPEHPK3PXP");
  });
  it("rejects invalid characters and empty", () => {
    expect(() => normalizeBase32("JBSW1")).toThrow(TotpSecretError);
    expect(() => normalizeBase32(" = - ")).toThrow(TotpSecretError);
  });
  it("rejects a secret that decodes to zero bytes, accepts one byte", () => {
    expect(() => normalizeBase32("A")).toThrow(TotpSecretError);
    expect(normalizeBase32("AB")).toBe("AB");
    expect(base32Decode("AB")).toHaveLength(1);
    expect(TotpConfigSchema.safeParse({ secret: "A" }).success).toBe(false);
    expect(TotpConfigSchema.safeParse({ secret: "AB" }).success).toBe(true);
    expect(() => parseOtpauthUri("otpauth://totp/x?secret=A")).toThrow(TotpSecretError);
  });
  it("hotp wraps WebCrypto failures (empty key) in TotpSecretError", async () => {
    await expect(hotp(new Uint8Array(0), 0n, "SHA1", 6)).rejects.toBeInstanceOf(TotpSecretError);
  });
  it("round-trips and matches RFC 4648", () => {
    expect(base32Encode(utf8("foobar"))).toBe("MZXW6YTBOI");
    expect(new TextDecoder().decode(base32Decode("MZXW6YTBOI"))).toBe("foobar");
    const b = Uint8Array.from([0, 255, 1, 128, 7, 9, 200]);
    expect(base32Decode(base32Encode(b))).toEqual(b);
  });
  it("ignores non-zero tail bits and rejects unnormalized input", () => {
    expect(base32Decode("MZXW6YTBOJ")).toEqual(base32Decode("MZXW6YTBOI"));
    expect(() => base32Decode("mzxw")).toThrow(TotpSecretError);
  });
});

describe("hotp counter encoding", () => {
  it("encodes counters above 2^32 as two big-endian halves", async () => {
    // RFC 4226 key; counter 2^32 + 1 must differ from counter 1 and be stable.
    const key = utf8(SEED1);
    const big = await hotp(key, 2n ** 32n + 1n, "SHA1", 6);
    expect(big).not.toBe(await hotp(key, 1n, "SHA1", 6));
    expect(big).toBe(await hotp(key, 2n ** 32n + 1n, "SHA1", 6));
  });
});

describe("secondsRemaining", () => {
  it("counts down within the period", () => {
    const c = cfg(SEED1, "SHA1");
    expect(secondsRemaining(c, 59_000)).toBe(1);
    expect(secondsRemaining(c, 60_000)).toBe(30);
    expect(secondsRemaining(c, 0)).toBe(30);
  });
});

describe("otpauth", () => {
  it("parses a full URI", () => {
    const c = parseOtpauthUri(
      "otpauth://totp/ACME%20Co:jane@x.com?secret=JBSWY3DPEHPK3PXP&issuer=ACME%20Co&digits=8&algorithm=SHA256",
    );
    expect(c).toMatchObject({
      secret: "JBSWY3DPEHPK3PXP",
      issuer: "ACME Co",
      label: "jane@x.com",
      digits: 8,
      algorithm: "SHA256",
      period: 30,
    });
  });
  it("issuer param wins over label prefix; label without prefix kept", () => {
    expect(parseOtpauthUri("otpauth://totp/Old:bob?secret=JBSWY3DPEHPK3PXP&issuer=New")).toMatchObject({
      issuer: "New",
      label: "bob",
    });
    expect(parseOtpauthUri("otpauth://totp/bob?secret=JBSWY3DPEHPK3PXP")).toMatchObject({ label: "bob" });
    expect(parseOtpauthUri("otpauth://TOTP/Acme:%20bob?secret=jbsw y3dp").label).toBe("bob");
  });
  it("rejects bad URIs", () => {
    expect(() => parseOtpauthUri("otpauth://hotp/x?secret=JBSWY3DPEHPK3PXP&counter=1")).toThrow("HOTP not supported");
    expect(() => parseOtpauthUri("otpauth://foo/x?secret=JBSWY3DPEHPK3PXP")).toThrow(TotpSecretError);
    expect(() => parseOtpauthUri("https://totp/x?secret=JBSWY3DPEHPK3PXP")).toThrow(TotpSecretError);
    expect(() => parseOtpauthUri("otpauth://totp/x")).toThrow(TotpSecretError);
    expect(() => parseOtpauthUri("otpauth://totp/x?secret=JBSW1")).toThrow(TotpSecretError);
    expect(() => parseOtpauthUri("otpauth://totp/x?secret=JBSWY3DP&digits=9")).toThrow(TotpSecretError);
    expect(() => parseOtpauthUri("otpauth://totp/x?secret=JBSWY3DP&period=0")).toThrow(TotpSecretError);
    expect(() => parseOtpauthUri("otpauth://totp/x?secret=JBSWY3DP&algorithm=MD5")).toThrow(TotpSecretError);
    expect(() => parseOtpauthUri("not a uri")).toThrow(TotpSecretError);
  });
  it("treats + in the issuer param as a space", () => {
    expect(parseOtpauthUri("otpauth://totp/x?secret=JBSWY3DP&issuer=ACME+Co").issuer).toBe("ACME Co");
    expect(parseOtpauthUri("otpauth://totp/a+b?secret=JBSWY3DP").label).toBe("a+b");
  });
  it("handles a missing query and ignores a #fragment and unknown params", () => {
    expect(() => parseOtpauthUri("otpauth://totp/x")).toThrow("no secret");
    expect(() => parseOtpauthUri("otpauth://totp")).toThrow("no secret");
    const c = parseOtpauthUri("otpauth://totp/x?secret=JBSWY3DP&foo=bar#digits=8");
    expect(c.digits).toBe(6);
    expect(c.secret).toBe("JBSWY3DP");
    expect(parseOtpauthUri("OtpAuth://TOTP/x?secret=JBSWY3DP").secret).toBe("JBSWY3DP");
  });
  it("maps bad percent-encoding to TotpSecretError", () => {
    expect(() => parseOtpauthUri("otpauth://totp/%E0%A4%A?secret=JBSWY3DP")).toThrow(TotpSecretError);
    expect(() => parseOtpauthUri("otpauth://totp/x?secret=JBSWY3DP&issuer=%E0%A4%A")).toThrow(TotpSecretError);
  });
  it("round-trips", () => {
    const c: TotpConfig = {
      secret: "JBSWY3DPEHPK3PXP",
      algorithm: "SHA512",
      digits: 7,
      period: 60,
      issuer: "A:B & Co",
      label: "jane doe@x.com",
    };
    expect(parseOtpauthUri(toOtpauthUri(c))).toEqual(c);
    const bare: TotpConfig = { secret: "JBSWY3DPEHPK3PXP", algorithm: "SHA1", digits: 6, period: 30 };
    expect(toOtpauthUri(bare)).not.toContain("issuer");
    expect(parseOtpauthUri(toOtpauthUri(bare))).toEqual(bare);
  });

  it("writes half a surrogate pair as U+FFFD, and whole ones as they are", () => {
    const c = { secret: "JBSWY3DPEHPK3PXP", algorithm: "SHA1" as const, digits: 6 as const, period: 30 };
    const back = parseOtpauthUri(toOtpauthUri({ ...c, issuer: "\udc00\ud83d\ude00", label: "x\ud800\ud83d\ude00\ud800" }));
    expect(back).toEqual({ ...c, issuer: "\ufffd\ud83d\ude00", label: "x\ufffd\ud83d\ude00\ufffd" });
  });
});

describe("parseTotpInput", () => {
  it("accepts raw secrets and URIs", () => {
    expect(parseTotpInput("  jbsw y3dp ehpk 3pxp ")).toEqual({
      secret: "JBSWY3DPEHPK3PXP",
      algorithm: "SHA1",
      digits: 6,
      period: 30,
    });
    expect(parseTotpInput(" OTPAUTH://totp/x?secret=JBSWY3DP&digits=8").digits).toBe(8);
    expect(() => parseTotpInput("nope!")).toThrow(TotpSecretError);
  });
});

describe("schema integration", () => {
  it("caps period at 86400", () => {
    expect(TotpConfigSchema.safeParse({ secret: "JBSWY3DP", period: 86400 }).success).toBe(true);
    expect(TotpConfigSchema.safeParse({ secret: "JBSWY3DP", period: 86401 }).success).toBe(false);
  });
  it("normalizes and rejects invalid secrets", () => {
    const r = TotpConfigSchema.safeParse({ secret: "jbsw y3dp" });
    expect(r.success && r.data.secret).toBe("JBSWY3DP");
    expect(TotpConfigSchema.safeParse({ secret: "JBSW1" }).success).toBe(false);
    expect(ItemPayloadSchema.safeParse({ name: "t", totp: { secret: "!!!" } }).success).toBe(false);
  });
});

describe("review fixes", () => {
  it("round-trips a colon label without issuer", () => {
    const c: TotpConfig = { secret: "JBSWY3DPEHPK3PXP", algorithm: "SHA1", digits: 6, period: 30, label: "a:b" };
    expect(toOtpauthUri(c)).toContain("otpauth://totp/:a%3Ab?");
    expect(parseOtpauthUri(toOtpauthUri(c))).toEqual(c);
  });
  it("round-trips an issuer with empty label", () => {
    const c: TotpConfig = { secret: "JBSWY3DPEHPK3PXP", algorithm: "SHA1", digits: 6, period: 30, issuer: "ACME" };
    expect(parseOtpauthUri(toOtpauthUri(c))).toEqual(c);
  });
  it("trims issuer param and treats empty as absent", () => {
    expect(parseOtpauthUri("otpauth://totp/Old:bob?secret=JBSWY3DP&issuer=%20New%20").issuer).toBe("New");
    expect(parseOtpauthUri("otpauth://totp/Old:bob?secret=JBSWY3DP&issuer=%20").issuer).toBe("Old");
  });
  it("validates period range", () => {
    const base = "otpauth://totp/x?secret=JBSWY3DP&period=";
    expect(parseOtpauthUri(base + "86400").period).toBe(86400);
    expect(() => parseOtpauthUri(base + "86401")).toThrow(TotpSecretError);
    expect(() => parseOtpauthUri(base + "99999999999999999999")).toThrow(TotpSecretError);
  });
  it("supports period 60 and 7 digits", async () => {
    const c: TotpConfig = { ...cfg(SEED1, "SHA1"), period: 60 };
    const t = 1234567890;
    expect(await generateTotp(c, t * 1000)).toBe(await hotp(utf8(SEED1), BigInt(Math.floor(t / 60)), "SHA1", 8));
    expect(await hotp(utf8(SEED1), 0n, "SHA1", 7)).toBe("4755224");
  });
});
