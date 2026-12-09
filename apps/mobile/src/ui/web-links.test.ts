import { describe, expect, it } from "vitest";
import { webAppUrl } from "./web-links";

describe("webAppUrl", () => {
  it("points at the web app's pages on the server", () => {
    const s = "https://vault.example.nl";
    expect(webAppUrl(s, "register")).toBe("https://vault.example.nl/register");
    expect(webAppUrl(s, "recover")).toBe("https://vault.example.nl/recover");
    expect(webAppUrl(s, "settings")).toBe("https://vault.example.nl/vault/settings");
    expect(webAppUrl(s, "import")).toBe("https://vault.example.nl/vault/import");
    expect(webAppUrl(s, "export")).toBe("https://vault.example.nl/vault/export");
    expect(webAppUrl(s, "feedback")).toBe("https://vault.example.nl/feedback");
    expect(webAppUrl(s, "teams")).toBe("https://vault.example.nl/teams");
  });

  it("does not double the slash", () => {
    expect(webAppUrl("http://10.0.2.2:5173/", "register")).toBe("http://10.0.2.2:5173/register");
  });
});
