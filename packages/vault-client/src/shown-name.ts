/** A space's name as every screen shows it: a team is marked as one, because its admin can name it "My vault" too. */
export const vaultLabel = (name: string, team: boolean): string => (team ? `Team: ${name}` : name);

/** Signs that show nothing themselves, or turn the text around them; not the ones that make one picture of several. */
const UNSEEN = /[\u00ad\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]+/g;
/** Signs that are only a blank: spaces, new lines, and letters without a picture. */
const BLANK = /[\s\u115f\u1160\u2800\u3164\uffa0]+/g;
/** How much of a name is shown next to a date. */
const MAX_DATED = 40;

/**
 * The name of a team or vault, with since when the user has it where it needs one (TeamView.since). The name can be an
 * admin's: next to a date it gets no sign that hides it or turns it around, nor so much text that it falls off the screen.
 */
export const shownName = (t: { name: string; since?: string | undefined }): string => {
  if (!t.since) return t.name;
  const name = t.name.slice(0, 2_000).replace(UNSEEN, "").replace(BLANK, " ").trim();
  const cut = name.length > MAX_DATED ? `${name.slice(0, MAX_DATED).replace(/[\ud800-\udbff]$/, "").trimEnd()}…` : name;
  return `${cut} (since ${t.since})`.trimStart();
};

/** What a name looks like on a screen: without case, spacing, accents and signs that don't show. */
export const looksLike = (name: string): string =>
  name
    .replace(/[\p{Default_Ignorable_Code_Point}\p{C}\p{M}\s\u2800]+/gu, "")
    .slice(0, 200)
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();
