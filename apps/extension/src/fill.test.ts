// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { fillLogin } from "./fill";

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
    expect(fillLogin("me@example.com", "s3cret")).toBe("filled");
    expect(val("u")).toBe("me@example.com");
    expect(val("p")).toBe("s3cret");
    expect(seen).toEqual(["me@example.com", "s3cret"]);
    expect(changes).toBe(1);
  });

  it("returns no_form and changes nothing without a password field", () => {
    page(`<form><input id="u" type="text" value="keep"></form>`);
    expect(fillLogin("me", "pw")).toBe("no_form");
    expect(val("u")).toBe("keep");
  });

  it("skips hidden password fields and fills the visible one", () => {
    page(`
      <input id="h1" type="password" style="display:none">
      <div hidden><input id="h2" type="password"></div>
      <input id="h3" type="password" disabled>
      <input id="h4" type="password" readonly>
      <form><input id="u" type="text"><input id="p" type="password"></form>`);
    expect(fillLogin("me", "pw")).toBe("filled");
    expect(val("p")).toBe("pw");
    expect(val("u")).toBe("me");
    for (const id of ["h1", "h2", "h3", "h4"]) expect(val(id)).toBe("");
  });

  it("leaves the username alone when given null", () => {
    page(`<form><input id="u" type="text" value="old"><input id="p" type="password"></form>`);
    expect(fillLogin(null, "pw")).toBe("filled");
    expect(val("u")).toBe("old");
    expect(val("p")).toBe("pw");
  });

  it("leaves the password alone when given null", () => {
    page(`<form><input id="u"><input id="p" type="password" value="old"></form>`);
    fillLogin("me", null);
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
    fillLogin("me", "pw");
    expect(val("near")).toBe("me");
    for (const id of ["outside", "far", "hid", "inv"]) expect(val(id)).toBe("");
  });

  it("falls back to the document when the password has no form", () => {
    page(`<input id="u"><input id="p" type="password">`);
    fillLogin("me", "pw");
    expect(val("u")).toBe("me");
  });

  it("does not fill a username that comes after the password", () => {
    page(`<form><input id="p" type="password"><input id="u" type="text"></form>`);
    fillLogin("me", "pw");
    expect(val("u")).toBe("");
  });

  it("is self-contained: a serialized copy runs without module scope", () => {
    page(`<form><input id="u" type="email"><input id="p" type="password"></form>`);
    const copy = new Function(`return (${fillLogin.toString()})`)() as typeof fillLogin;
    expect(copy("me", "pw")).toBe("filled");
    expect(val("u")).toBe("me");
    expect(val("p")).toBe("pw");
  });
});
