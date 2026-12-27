import type { RegionsInfo } from "@vault/api-client";
import type { FeedbackInput, MobileSession, SessionState } from "../session";
import type { AppearanceChoice, AutoLockChoice, GeneratorSettings, VaultChoice } from "../platform/settings";
import type { ItemFormValues } from "../item-form";
import type { RefusedRow, SyncStatus, TeamCheck, VaultOption } from "../vault-data";
import type { EditStart, FolderRow, ItemRow, TeamToCheck } from "../views";

export const BASE_STATE: SessionState = {
  phase: "anon",
  userId: null,
  email: null,
  server: "https://vault.gekophetweb.nl",
  totpRequired: false,
  notice: null,
  biometric: "off",
  offerBiometrics: false,
  vaultChoice: "all",
  appearance: "system",
};

/** A MobileSession stand-in for screen tests (Jest): every method a screen calls is a jest.fn. */
export class FakeSession {
  private st: SessionState;
  private readonly listeners = new Set<() => void>();
  regionsResult: RegionsInfo | null = null;

  // What the settings and generator screens read.
  autoLock: AutoLockChoice = 5;
  generator: GeneratorSettings = {
    mode: "password",
    // As DEFAULT_PASSWORD_OPTIONS and the web app's passphrase defaults (Jest cannot load @vault/core).
    password: { length: 20, upper: true, lower: true, digits: true, symbols: true, avoidAmbiguous: false, minPerSet: 1 },
    passphrase: { words: 5, separator: "-", capitalize: false, includeNumber: false },
  };
  bioAvailable = true;
  fingerprint = "AAAA BBBB CCCC DDDD";

  // What the vault screens read (set by the test; `changed()` tells the screens it changed).
  rowData: ItemRow[] = [];
  folderData: FolderRow[] = [];
  options: VaultOption[] = [{ id: "personal", name: "My vault", kind: "mine" }];
  teams: { id: string; name: string; rejoined: boolean }[] = [];
  mismatched: { id: string; name: string; hint: string | null; canCheckAgain: boolean; heldKeyMismatch: boolean }[] = [];
  awaiting: TeamToCheck[] = [];
  reconfirmWait: { id: string; name: string }[] = [];
  unvouched = false;
  teamCheck: TeamCheck = {
    adminLabel: "an admin of Crew",
    warning: null,
    groups: Array.from({ length: 12 }, (_, i) => String(10000 + i)),
    ask: [2, 7],
    qr: "qr-mine",
    submit: async () => true,
    submitQr: async () => true,
  };
  status: SyncStatus = { pending: 0, error: null, rejected: 0, warnings: [], syncing: false, offline: false };
  private readonly dataListeners = new Set<() => void>();

  readonly signIn = jest.fn<Promise<void>, [email: string, password: string]>(async () => {});
  readonly submitTotp = jest.fn<Promise<void>, [code: string]>(async () => {});
  readonly cancelSignIn = jest.fn(async () => {});
  readonly setServer = jest.fn<Promise<void>, [input: string]>(async () => {});
  readonly unlock = jest.fn<Promise<void>, [password: string]>(async () => {});
  readonly unlockWithBiometrics = jest.fn(async () => {});
  readonly enableBiometrics = jest.fn(async () => {});
  readonly disableBiometrics = jest.fn(async () => {});
  readonly biometricsAvailable = jest.fn(async () => this.bioAvailable);
  readonly autoLockChoice = jest.fn(async () => this.autoLock);
  readonly setAutoLock = jest.fn<Promise<void>, [choice: AutoLockChoice]>(async (choice) => {
    this.autoLock = choice;
  });
  readonly setAppearance = jest.fn<Promise<void>, [choice: AppearanceChoice]>(async (choice) => {
    this.set({ appearance: choice });
  });
  readonly generatorSettings = jest.fn(async () => this.generator);
  readonly saveGeneratorSettings = jest.fn<Promise<void>, [settings: GeneratorSettings]>(async (settings) => {
    this.generator = settings;
  });
  readonly account = jest.fn(() => ({ myFingerprint: async () => this.fingerprint }));
  readonly declineBiometricOffer = jest.fn(async () => {});
  readonly onAppState = jest.fn<void, [state: "active" | "background"]>(() => {});
  readonly pendingCount = jest.fn<Promise<number>, []>(async () => 0);
  readonly signOut = jest.fn(async () => {});
  readonly touch = jest.fn(() => {});
  readonly regions = jest.fn(async () => this.regionsResult);
  readonly syncNow = jest.fn(async () => {});
  readonly lock = jest.fn(async () => {});
  readonly rows = jest.fn<ItemRow[], [choice: VaultChoice]>(() => this.rowData);
  readonly folders = jest.fn<FolderRow[], [choice: VaultChoice]>(() => this.folderData);
  readonly item = jest.fn((vault: string, id: string) => this.rowData.find((r) => r.vault === vault && r.id === id) ?? null);
  readonly vaultOptions = jest.fn(() => this.options);
  readonly teamsToConfirm = jest.fn(() => this.teams);
  readonly acknowledgeTeam = jest.fn<Promise<void>, [teamId: string]>(async () => {});
  readonly teamsToCheck = jest.fn(() => this.awaiting);
  readonly teamsAwaitingReconfirm = jest.fn(() => this.reconfirmWait);
  readonly startTeamCheck = jest.fn<Promise<TeamCheck>, [teamId: string]>(async () => this.teamCheck);
  reconfirmAdminList: { userId: string; label: string }[] = [{ userId: "u1", label: "ann@example.com" }];
  readonly reconfirmAdmins = jest.fn<Promise<{ userId: string; label: string }[]>, [teamId: string]>(async () => this.reconfirmAdminList);
  readonly startReconfirmCheck = jest.fn<Promise<TeamCheck>, [teamId: string, adminUserId: string]>(async () => this.teamCheck);
  readonly mismatchedTeams = jest.fn(() => this.mismatched);
  readonly deviceUnvouched = jest.fn(() => this.unvouched);
  readonly vouchDevice = jest.fn<Promise<void>, []>(async () => {
    this.unvouched = false;
  });
  readonly checkTeamAgain = jest.fn<Promise<void>, [teamId: string]>(async () => {});
  readonly resetTeamAnchor = jest.fn<Promise<void>, [teamId: string, password: string]>(async () => {});
  readonly createVault = jest.fn<Promise<string>, [name: string]>(async () => "new-vault");
  readonly createTeam = jest.fn<Promise<string>, [name: string]>(async () => "new-team");
  readonly renameSpace = jest.fn<Promise<void>, [id: string, name: string]>(async () => {});
  readonly deleteSpace = jest.fn<Promise<void>, [id: string, password: string, totpCode?: string]>(async () => {});
  readonly writableVaults = jest.fn(() => this.options);
  readonly saveItem = jest.fn<Promise<string>, [values: ItemFormValues, start?: EditStart]>(async () => "new-id");
  readonly release = jest.fn(() => {});
  readonly holdForSystemUi = jest.fn(() => this.release);
  readonly deleteItem = jest.fn<Promise<void>, [vault: string, id: string]>(async () => {});
  readonly syncStatus = jest.fn(() => this.status);
  refused: RefusedRow[] = [];
  readonly refusedChanges = jest.fn(() => this.refused);
  readonly saveRefused = jest.fn<Promise<void>, [vault: string, id: string]>(async () => {});
  readonly discardRefused = jest.fn<Promise<void>, [vault: string, id: string]>(async () => {});
  readonly sendFeedback = jest.fn<Promise<string>, [input: FeedbackInput]>(async () => "fb-1");
  readonly setVaultChoice = jest.fn<Promise<void>, [choice: VaultChoice]>(async (choice) => {
    this.set({ vaultChoice: choice });
  });
  readonly totp = jest.fn<Promise<{ code: string; remaining: number }>, [config: unknown]>(async () => ({ code: "123456", remaining: 12 }));
  readonly subscribeData = (fn: () => void): (() => void) => {
    this.dataListeners.add(fn);
    return () => void this.dataListeners.delete(fn);
  };

  constructor(patch: Partial<SessionState> = {}) {
    this.st = { ...BASE_STATE, ...patch };
  }

  state = (): SessionState => this.st;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  /** Changes the state the way the real session does: a new object, then every listener. */
  set(patch: Partial<SessionState>): void {
    this.st = { ...this.st, ...patch };
    for (const fn of [...this.listeners]) fn();
  }

  /** The vault data changed (an item saved, a sync): the screens read it again. */
  changed(): void {
    for (const fn of [...this.dataListeners]) fn();
  }

  asSession(): MobileSession {
    return this as unknown as MobileSession;
  }
}

export const EU_REGIONS: RegionsInfo = {
  current: "eu",
  regions: [
    { id: "eu", name: "Europe", origin: "https://vault.gekophetweb.nl" },
    { id: "us", name: "United States", origin: "https://us.vault.gekophetweb.nl" },
  ],
};

/**
 * An error with a code, as ApiError and VaultError have (the screens read the code, never the class:
 * Jest cannot load @vault/core). The real classes are covered by src/ui/errors.test.ts.
 */
export function coded(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

type PayloadInput = {
  name: string;
  username?: string;
  password?: string;
  urls?: string[];
  totp?: boolean;
  notes?: string;
  fields?: { name: string; value: string; hidden: boolean }[];
  favorite?: boolean;
};

/** An ItemRow for screen tests (built by hand: Jest cannot load @vault/core's newItemPayload). */
export function fakeRow(id: string, p: PayloadInput, over: Partial<ItemRow> = {}): ItemRow {
  return {
    id,
    vault: "personal",
    vaultName: "My vault",
    team: false,
    folderId: null,
    revision: 1,
    version: `v-${id}`,
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...over,
    payload: {
      v: 1,
      type: "login",
      name: p.name,
      ...(p.username !== undefined ? { username: p.username } : {}),
      ...(p.password !== undefined ? { password: p.password } : {}),
      urls: (p.urls ?? []).map((url) => ({ url, match: "domain" as const })),
      ...(p.totp ? { totp: { secret: "GEZDGNBVGY3TQOJQ", algorithm: "SHA1" as const, digits: 6 as const, period: 30 } } : {}),
      ...(p.notes !== undefined ? { notes: p.notes } : {}),
      fields: p.fields ?? [],
      passwordHistory: [],
      favorite: p.favorite ?? false,
    },
  };
}

/** A ClipboardGuard stand-in: records what was copied. */
export function fakeGuard() {
  return {
    copy: jest.fn<Promise<void>, [text: string, secret: boolean]>(async () => {}),
    onForeground: jest.fn(async () => {}),
    onBackground: jest.fn(() => {}),
    clearNow: jest.fn(async () => {}),
  };
}
