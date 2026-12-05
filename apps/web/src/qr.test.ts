import { describe, expect, it } from "vitest";
import QRCode from "qrcode";
import { decodeQrPixels, totpFromQrText } from "./qr";

const URI = "otpauth://totp/Example:alice@example.com?secret=JBSWY3DPEHPK3PXP&issuer=Example&digits=6&period=30";

/** Renders a QR code to RGBA pixels (with a quiet zone), as a camera frame or screenshot would give. */
function qrPixels(text: string, { scale = 4, margin = 4, invert = false } = {}) {
  const { modules } = QRCode.create(text, { errorCorrectionLevel: "M" });
  const side = (modules.size + margin * 2) * scale;
  const data = new Uint8ClampedArray(side * side * 4);
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const mx = Math.floor(x / scale) - margin;
      const my = Math.floor(y / scale) - margin;
      const inside = mx >= 0 && my >= 0 && mx < modules.size && my < modules.size;
      const dark = (inside && modules.get(my, mx) === 1) !== invert;
      const v = dark ? 0 : 255;
      data.set([v, v, v, 255], (y * side + x) * 4);
    }
  }
  return { data, width: side, height: side };
}

describe("decodeQrPixels", () => {
  it("reads an otpauth link from a QR code", () => {
    const { data, width, height } = qrPixels(URI);
    expect(decodeQrPixels(data, width, height)).toBe(URI);
  });

  it("reads a light-on-dark QR code", () => {
    const { data, width, height } = qrPixels(URI, { invert: true });
    expect(decodeQrPixels(data, width, height)).toBe(URI);
  });

  it("returns null when there is no QR code", () => {
    const data = new Uint8ClampedArray(64 * 64 * 4).fill(255);
    expect(decodeQrPixels(data, 64, 64)).toBeNull();
  });
});

describe("totpFromQrText", () => {
  it("turns an otpauth link into a TOTP config", () => {
    expect(totpFromQrText(URI)).toEqual({
      ok: true,
      config: {
        secret: "JBSWY3DPEHPK3PXP",
        algorithm: "SHA1",
        digits: 6,
        period: 30,
        issuer: "Example",
        label: "alice@example.com",
      },
    });
  });

  it("points Google Authenticator export codes to Import", () => {
    const r = totpFromQrText("otpauth-migration://offline?data=CjEKCkhlbGxvId6tvu8SBGFiY2QaBHRlc3Q");
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("Import") });
  });

  it("refuses HOTP, plain text and broken links", () => {
    expect(totpFromQrText("otpauth://hotp/x?secret=JBSWY3DPEHPK3PXP&counter=1")).toMatchObject({
      ok: false,
      error: expect.stringContaining("HOTP"),
    });
    expect(totpFromQrText("https://example.com")).toMatchObject({ ok: false, error: expect.stringContaining("isn't") });
    expect(totpFromQrText("otpauth://totp/x?issuer=nosecret")).toMatchObject({ ok: false });
  });
});
