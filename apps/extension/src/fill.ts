/**
 * Runs inside the page (top frame) via `scripting.executeScript`, which serializes it: it MUST stay
 * self-contained (no imports, no module-scope references), helpers included. It is covered by a test
 * that rebuilds it from `toString()`.
 *
 * "Visible" = not `type=hidden`, not disabled/readOnly, and neither the element nor an ancestor has
 * the `hidden` attribute, `display:none` or (computed) `visibility:hidden`/`collapse`. This is
 * computed-style based on purpose: it behaves the same in jsdom (no layout) and in a browser.
 */
export function fillLogin(username: string | null, password: string | null): "filled" | "no_form" {
  const usable = (el: HTMLInputElement): boolean => {
    if (el.type === "hidden" || el.disabled || el.readOnly) return false;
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

  if (username !== null) {
    const textLike = (el: HTMLInputElement): boolean => {
      const t = (el.getAttribute("type") ?? "text").toLowerCase();
      return (t === "text" || t === "email" || t === "tel") && usable(el);
    };
    const preceding = (root: ParentNode): HTMLInputElement | undefined =>
      Array.from(root.querySelectorAll<HTMLInputElement>("input"))
        .filter((el) => el !== passwordField && textLike(el) && !!(el.compareDocumentPosition(passwordField) & Node.DOCUMENT_POSITION_FOLLOWING))
        .pop();
    const field = (passwordField.form ? preceding(passwordField.form) : undefined) ?? preceding(document);
    if (field) setValue(field, username);
  }
  if (password !== null) setValue(passwordField, password);
  return "filled";
}
