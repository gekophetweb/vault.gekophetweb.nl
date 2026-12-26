/**
 * Runs inside the page (default ISOLATED world: its args are not visible to page JS) (top frame) via `scripting.executeScript`, which serializes it: it MUST stay
 * self-contained (no imports, no module-scope references), helpers included. It is covered by a test
 * that rebuilds it from `toString()`.
 *
 * "Visible" = not `type=hidden`, not disabled/readOnly, and neither the element nor an ancestor has
 * the `hidden` attribute, `display:none` or (computed) `visibility:hidden`/`collapse`. This is
 * computed-style based on purpose: it behaves the same in jsdom (no layout) and in a browser.
 */
export function fillLogin(
  username: string | null,
  password: string | null,
  expectedOrigin: string,
): "filled" | "no_form" | "wrong_site" {
  // The page may have navigated since the popup checked the tab: never fill another origin.
  // Nor a page the site keeps apart from itself with a sandbox header (files others uploaded, say): its address is the site's, but
  // its own origin is "null" (security review 2026-12-26, tenth round).
  if (location.origin !== expectedOrigin || self.origin !== expectedOrigin) return "wrong_site";
  const usable = (el: HTMLInputElement): boolean => {
    if (el.type === "hidden" || el.disabled || el.readOnly) return false;
    // Real browsers only (jsdom has neither): reject opacity:0, closed <details>, clipped/zero-size honeypots.
    if (typeof el.checkVisibility === "function") {
      if (el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) === false) return false;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
    }
    const vis = getComputedStyle(el).visibility;
    if (vis === "hidden" || vis === "collapse") return false;
    for (let n: Element | null = el; n; n = n.parentElement) {
      if ((n as HTMLElement).hidden || getComputedStyle(n).display === "none") return false;
    }
    return true;
  };
  const setValue = (el: HTMLInputElement, value: string): void => {
    // The native setter bypasses framework-managed value trackers (React) so the events register.
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };

  const passwordField = Array.from(document.querySelectorAll<HTMLInputElement>("input[type=password]")).find(usable);
  if (!passwordField) return "no_form";

  let wrote = false;
  if (username !== null) {
    const textLike = (el: HTMLInputElement): boolean => {
      const t = el.type;
      return (t === "text" || t === "email" || t === "tel") && usable(el);
    };
    const preceding = (root: ParentNode): HTMLInputElement | undefined =>
      Array.from(root.querySelectorAll<HTMLInputElement>("input"))
        .filter((el) => el !== passwordField && textLike(el) && !!(el.compareDocumentPosition(passwordField) & Node.DOCUMENT_POSITION_FOLLOWING))
        .pop();
    // Inside a form the username stays in that form; only a formless password searches the document.
    const field = passwordField.form ? preceding(passwordField.form) : preceding(document);
    if (field) {
      setValue(field, username);
      wrote = true;
    }
  }
  if (password !== null) {
    setValue(passwordField, password);
    wrote = true;
  }
  return wrote ? "filled" : "no_form";
}
