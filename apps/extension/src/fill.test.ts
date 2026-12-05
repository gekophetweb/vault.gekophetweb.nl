// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { fillLogin } from "./fill";

const ORIGIN = location.origin;
const page = (html: string) => {
  document.body.innerHTML = html;
};
const val = (id: string) => (document.getElementById(id) as HTMLInputElement).value;
afterEach(() => {
  document.body.innerHTML = "";
});

describe("fillLogin", () => {
  it("fills email + password and notifies page listeners (React-style)", () => {
    page(`<form><input id="u" type="email"><input id="p" type="password"></form>`);
    const seen: string[] = [];
    for (const id of ["u", "p"]) {
      document.getElementById(id)!.addEventListener("input", (e) => seen.push((e.target as HTMLInputElement).value));
    }
    let changes = 0;
    document.getElementById("p")!.addEventListener("change", () => changes++);
    expect(fillLogin("me@example.com", "s3cret", ORIGIN)).toBe("filled");
    expect(val("u")).toBe("me@example.com");
    expect(val("p")).toBe("s3cret");
    expect(seen).toEqual(["me@example.com", "s3cret"]);
    expect(changes).toBe(1);
  });

  it("returns no_form and changes nothing without a password field", () => {
    page(`<form><input id="u" type="text" value="keep"></form>`);
    expect(fillLogin("me", "pw", ORIGIN)).toBe("no_form");
    expect(val("u")).toBe("keep");
  });

  it("skips hidden password fields and fills the visible one", () => {
    page(`
      <input id="h1" type="password" style="display:none">
      <div hidden><input id="h2" type="password"></div>
      <input id="h3" type="password" disabled>
      <input id="h4" type="password" readonly>
      <form><input id="u" type="text"><input id="p" type="password"></form>`);
    expect(fillLogin("me", "pw", ORIGIN)).toBe("filled");
    expect(val("p")).toBe("pw");
    expect(val("u")).toBe("me");
    for (const id of ["h1", "h2", "h3", "h4"]) expect(val(id)).toBe("");
  });

  it("leaves the username alone when given null", () => {
    page(`<form><input id="u" type="text" value="old"><input id="p" type="password"></form>`);
    expect(fillLogin(null, "pw", ORIGIN)).toBe("filled");
    expect(val("u")).toBe("old");
    expect(val("p")).toBe("pw");
  });

  it("leaves the password alone when given null", () => {
    page(`<form><input id="u"><input id="p" type="password" value="old"></form>`);
    fillLogin("me", null, ORIGIN);
    expect(val("u")).toBe("me");
    expect(val("p")).toBe("old");
  });

  it("picks the nearest preceding visible text-like input in the same form", () => {
    page(`
      <input id="outside" type="text">
      <form>
        <input id="far" type="text">
        <input id="hid" type="hidden">
        <input id="inv" type="text" style="visibility:hidden">
        <input id="near" type="tel">
        <input id="chk" type="checkbox">
        <input id="p" type="password">
      </form>`);
    fillLogin("me", "pw", ORIGIN);
    expect(val("near")).toBe("me");
    for (const id of ["outside", "far", "hid", "inv"]) expect(val(id)).toBe("");
  });

  it("falls back to the document when the password has no form", () => {
    page(`<input id="u"><input id="p" type="password">`);
    fillLogin("me", "pw", ORIGIN);
    expect(val("u")).toBe("me");
  });

  it("does not fill a username that comes after the password", () => {
    page(`<form><input id="p" type="password"><input id="u" type="text"></form>`);
    fillLogin("me", "pw", ORIGIN);
    expect(val("u")).toBe("");
  });

  it("is self-contained: a serialized copy runs without module scope", () => {
    page(`<form><input id="u" type="email"><input id="p" type="password"></form>`);
    const copy = new Function(`return (${fillLogin.toString()})`)() as typeof fillLogin;
    expect(copy("me", "pw", ORIGIN)).toBe("filled");
    expect(val("u")).toBe("me");
    expect(val("p")).toBe("pw");
  });

  it("refuses to fill when the page origin is not the checked one", () => {
    page(`<form><input id="u"><input id="p" type="password"></form>`);
    expect(fillLogin("me", "pw", "https://other.example")).toBe("wrong_site");
    expect(val("u")).toBe("");
    expect(val("p")).toBe("");
  });

  it("does not take a username from outside the password's form", () => {
    page(`<input id="search"><form><input id="p" type="password"></form>`);
    fillLogin("me", "pw", ORIGIN);
    expect(val("search")).toBe("");
    expect(val("p")).toBe("pw");
  });

  it("returns no_form when nothing was written", () => {
    page(`<form><input id="p" type="password"></form>`);
    expect(fillLogin(null, null, ORIGIN)).toBe("no_form");
    expect(fillLogin("me", null, ORIGIN)).toBe("no_form"); // no username field to write to
  });

  it("skips decoys that a browser reports as invisible or zero-size", () => {
    page(`<form><input id="d" type="password"><input id="d2" type="password"><input id="p" type="password"></form>`);
    const proto = HTMLInputElement.prototype as unknown as { checkVisibility?: unknown };
    const rect = (w: number, h: number) => ({ width: w, height: h }) as DOMRect;
    proto.checkVisibility = function (this: HTMLInputElement) {
      return this.id !== "d";
    };
    const spy = vi.spyOn(HTMLInputElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLInputElement) {
      return this.id === "d2" ? rect(0, 0) : rect(100, 20);
    });
    try {
      expect(fillLogin(null, "pw", ORIGIN)).toBe("filled");
    } finally {
      delete proto.checkVisibility;
      spy.mockRestore();
    }
    expect(val("d")).toBe("");
    expect(val("d2")).toBe("");
    expect(val("p")).toBe("pw");
  });
});
