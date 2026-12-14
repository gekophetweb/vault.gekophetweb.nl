import { beforeEach, describe, expect, it, vi } from "vitest";
import { browser } from "wxt/browser";
import { newItemPayload } from "@vault/core";
import { fillLogin } from "./fill";
import { fillTab } from "./fill-handler";

const payload = newItemPayload({
  name: "Example",
  username: "me",
  password: "pw",
  urls: [{ url: "https://example.com/login", match: "domain" }],
});
const local = newItemPayload({ name: "Dev", username: "me", password: "pw", urls: [{ url: "http://localhost:3000/", match: "host" }] });
const req = (confirmed = false, site?: string) => ({ tabId: 7, confirmed, ...(site ? { site } : {}) });

let exec: ReturnType<typeof vi.fn>;
const tab = (url: string | undefined) => vi.spyOn(browser.tabs, "get").mockResolvedValue({ id: 7, url } as never);

beforeEach(() => {
  exec = vi.fn().mockResolvedValue([{ result: "filled" }]);
  (browser.scripting as unknown as { executeScript: unknown }).executeScript = exec;
});

describe("fillTab", () => {
  it("fills a matching https tab in the top frame only", async () => {
    tab("https://www.example.com/");
    expect(await fillTab(payload, req())).toEqual({ filled: true });
    expect(exec).toHaveBeenCalledWith({ target: { tabId: 7, frameIds: [0] }, func: fillLogin, args: ["me", "pw", "https://www.example.com"] });
  });

  it("asks for confirmation when the site does not match, without running a script", async () => {
    tab("https://evil.test/");
    expect(await fillTab(payload, req())).toEqual({
      filled: false,
      reason: "needs_confirm",
      itemSite: "https://example.com",
      tabSite: "https://evil.test",
    });
    expect(exec).not.toHaveBeenCalled();
  });

  it("runs a non-matching tab once confirmed", async () => {
    tab("https://evil.test/");
    expect(await fillTab(payload, req(true, "https://evil.test"))).toEqual({ filled: true });
    expect(exec).toHaveBeenCalledOnce();
  });

  it("asks for confirmation on a matching http page", async () => {
    tab("http://example.com/");
    expect(await fillTab(payload, req())).toMatchObject({ filled: false, reason: "needs_confirm", itemSite: "https://example.com", tabSite: "http://example.com" });
    expect(exec).not.toHaveBeenCalled();
  });

  it("allows http without asking on this computer only", async () => {
    tab("http://localhost:3000/");
    expect(await fillTab(local, req())).toEqual({ filled: true });
    for (const host of ["127.0.0.1", "127.8.9.10", "[::1]", "app.localhost"]) {
      const p = newItemPayload({ name: host, password: "pw", urls: [{ url: `http://${host}:8080/`, match: "host" }] });
      tab(`http://${host}:8080/`);
      expect(await fillTab(p, req()), host).toEqual({ filled: true });
    }
  });

  it("asks on http to a local-network address: others on the network can read or spoof it", async () => {
    for (const host of ["10.0.0.2", "172.16.0.1", "192.168.1.5", "169.254.1.1", "[fd12::1]", "[fe80::1]"]) {
      const p = newItemPayload({ name: host, password: "pw", urls: [{ url: `http://${host}/`, match: "host" }] });
      tab(`http://${host}/`);
      expect(await fillTab(p, req()), host).toMatchObject({ filled: false, reason: "needs_confirm" });
    }
  });

  it("asks when the page is on another port than the saved URL", async () => {
    const p = newItemPayload({ name: "x", password: "pw", urls: [{ url: "https://nas.example.com:5001/", match: "host" }] });
    tab("https://nas.example.com:8443/");
    expect(await fillTab(p, req())).toMatchObject({ filled: false, reason: "needs_confirm", tabSite: "https://nas.example.com:8443" });
    tab("https://nas.example.com:5001/login");
    expect(await fillTab(p, req())).toEqual({ filled: true });
    // The default port written out is the same port.
    const d = newItemPayload({ name: "d", password: "pw", urls: [{ url: "https://example.com/", match: "domain" }] });
    tab("https://www.example.com:443/");
    expect(await fillTab(d, req())).toEqual({ filled: true });
  });

  it("asks for confirmation on http to a public IP address", async () => {
    for (const host of ["203.0.113.5", "8.8.8.8", "172.32.0.1", "11.0.0.1", "[2001:db8::1]", "[::ffff:8.8.8.8]"]) {
      const p = newItemPayload({ name: host, password: "pw", urls: [{ url: `https://${host}/`, match: "host" }] });
      tab(`http://${host}/`);
      expect(await fillTab(p, req()), host).toMatchObject({ filled: false, reason: "needs_confirm" });
    }
  });

  it("does not treat look-alike hosts as local", async () => {
    const p = newItemPayload({ name: "x", password: "pw", urls: [{ url: "http://localhost.evil.com/", match: "host" }] });
    tab("http://localhost.evil.com/");
    expect(await fillTab(p, req())).toMatchObject({ reason: "needs_confirm" });
  });

  it("reports not_web for non-web tabs", async () => {
    for (const u of ["about:blank", "chrome://extensions", "opera://extensions", "brave://settings", undefined]) {
      tab(u);
      expect(await fillTab(payload, req(true))).toEqual({ filled: false, reason: "not_web" });
    }
    expect(exec).not.toHaveBeenCalled();
  });

  it("needs confirmation for an item without urls, and fills when confirmed", async () => {
    const bare = newItemPayload({ name: "Bare", password: "pw" });
    tab("https://example.com/");
    expect(await fillTab(bare, req())).toMatchObject({ reason: "needs_confirm", itemSite: "" });
    expect(await fillTab(bare, req(true, "https://example.com"))).toEqual({ filled: true });
  });

  it("maps no_form and a rejected injection to no_form; a closed tab too", async () => {
    tab("https://example.com/");
    exec.mockResolvedValueOnce([{ result: "no_form" }]);
    expect(await fillTab(payload, req())).toEqual({ filled: false, reason: "no_form" });
    exec.mockRejectedValueOnce(new Error("Cannot access a chrome:// URL"));
    expect(await fillTab(payload, req())).toEqual({ filled: false, reason: "no_form" });
    vi.spyOn(browser.tabs, "get").mockRejectedValue(new Error("No tab with id"));
    expect(await fillTab(payload, req())).toEqual({ filled: false, reason: "no_form" });
  });

  it("passes null for missing credentials", async () => {
    tab("https://example.com/");
    await fillTab(newItemPayload({ name: "x", urls: [{ url: "https://example.com/" }] }), req());
    expect(exec.mock.calls[0]![0].args).toEqual([null, null, "https://example.com"]);
  });

  it("reports wrong_site when the page changed before injection", async () => {
    tab("https://example.com/");
    exec.mockResolvedValueOnce([{ result: "wrong_site" }]);
    expect(await fillTab(payload, req())).toEqual({ filled: false, reason: "wrong_site" });
  });

  it("treats a confirmation without a site as not confirmed", async () => {
    tab("https://evil.test/");
    expect(await fillTab(payload, req(true))).toMatchObject({ filled: false, reason: "needs_confirm", tabSite: "https://evil.test" });
    expect(exec).not.toHaveBeenCalled();
  });

  it("binds a confirmation to the site the user was shown", async () => {
    tab("https://evil.test/");
    expect(await fillTab(payload, { ...req(true), site: "https://other.test" })).toMatchObject({ reason: "needs_confirm", tabSite: "https://evil.test" });
    expect(exec).not.toHaveBeenCalled();
    expect(await fillTab(payload, { ...req(true), site: "https://evil.test" })).toEqual({ filled: true });
  });

  it("does not let a confirmation given for https cover the same host on http", async () => {
    const p = newItemPayload({ name: "x", password: "pw", urls: [{ url: "https://other.org/", match: "host" }] });
    tab("http://other.org/");
    expect(await fillTab(p, req(true, "https://other.org"))).toMatchObject({ reason: "needs_confirm", tabSite: "http://other.org" });
    expect(exec).not.toHaveBeenCalled();
    expect(await fillTab(p, req(true, "http://other.org"))).toEqual({ filled: true });
  });

  it("shows only the origin of the item url", async () => {
    const p = newItemPayload({ name: "x", password: "pw", urls: [{ url: "https://example.com/a/b?token=1", match: "domain" }] });
    tab("https://evil.test/");
    expect(await fillTab(p, req())).toMatchObject({ itemSite: "https://example.com" });
    const q = newItemPayload({ name: "x", password: "pw", urls: [{ url: "not a url/secret?x=1", match: "domain" }] });
    expect(await fillTab(q, req())).toMatchObject({ itemSite: "" });
  });
});
