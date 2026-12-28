/** A space's name as every screen shows it: a team is marked as one, because its admin can name it "My vault" too. */
export const vaultLabel = (name: string, team: boolean): string => (team ? `Team: ${name}` : name);

/** The name of a team or vault, with since when the user has it where another one shows the same name (TeamView.since). */
export const shownName = (t: { name: string; since?: string | undefined }): string => (t.since ? `${t.name} (since ${t.since})` : t.name);

/** What a name looks like on a screen: without case, spacing, accents and signs that don't show. */
export const looksLike = (name: string): string =>
  name
    .replace(/[\p{Default_Ignorable_Code_Point}\p{C}\p{M}\s]+/gu, "")
    .slice(0, 200)
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();
