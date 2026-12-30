/** A space's name as every screen shows it: a team is marked as one, because its admin can name it "My vault" too. */
export const vaultLabel = (name: string, team: boolean): string => (team ? `Team: ${name}` : name);

/** Signs that show nothing themselves, or turn the text around them; not the ones that make one picture of several. */
const UNSEEN = /[\u00ad\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]+/g;
/** Signs that are only a blank: spaces, new lines, and letters without a picture. */
const BLANK = /[\s\u115f\u1160\u2800\u3164\uffa0]+/g;
/** Marks that are drawn over a sign: more than a few of them, or some without a sign, end up on the text around the name. */
const STACKED = /^\p{M}+|(?<=\p{M}{4})\p{M}+/gu;
/** Signs that end a quote, or look like it: two single ones too. */
const QUOTES = /["\u00ab\u00bb\u02ba\u02dd\u02ee\u05f4\u201c-\u201f\u2033\u2034\u2036\u2037\u2057\u275d\u275e\u2760\u2e42\u3003\u301d-\u301f\uff02\u{1f676}-\u{1f678}]|['`\u00b4\u2018-\u201b\u2032\u2035\uff07]{2,}/gu;

const cutAt = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max).replace(/[\ud800-\udbff]$/, "").trimEnd()}…` : s);

/**
 * A name of an item, a user or a folder, as lists, menus and pickers draw it: someone in a team can make one so long, and mix
 * so many scripts in it, that a browser needs seconds to lay it out (security audit 2026-12-29, fifteenth round). The item or
 * folder itself still has all of it.
 */
export const drawn = (name: string): string => cutAt(name, 150);

/** A name someone else can choose, without what hides or turns the text around it, and no longer than `max`. */
const plain = (name: string, max: number): string => cutAt(name.slice(0, 2_000).replace(UNSEEN, "").replace(BLANK, " ").trim().replace(STACKED, ""), max);

/**
 * The name of a team or vault, with since when the user has it where it needs one (TeamView.since). The name can be an
 * admin's, who can write a date in it too: the real one comes first, where a narrow screen doesn't cut it off.
 */
export const shownName = (t: { name: string; since?: string | undefined }): string =>
  t.since ? `(since ${t.since}) ${plain(t.name, 40)}`.trimEnd() : plain(t.name, 79);

/** A name inside a sentence of the app, between quotes: nothing in it ends them. */
export const quotedName = (name: string): string => plain(name.slice(0, 2_000).replace(QUOTES, "'"), 40);

/** What a name looks like on a screen: without case, spacing, accents and signs that don't show. */
export const looksLike = (name: string): string =>
  name
    .replace(/[\p{Default_Ignorable_Code_Point}\p{C}\p{M}\s\u2800]+/gu, "")
    .slice(0, 200)
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();
