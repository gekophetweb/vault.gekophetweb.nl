import { act, fireEvent, screen } from "@testing-library/react-native";
import { renderRouter } from "expo-router/testing-library";
import { router } from "expo-router";
import { Text } from "react-native";

import RootLayout from "../app/_layout";
import ItemScreen from "../app/item/[id]";
import ItemEditScreen from "../app/item/edit";
import ScanScreen from "../app/scan";
import type { ItemFormValues } from "../src/item-form";
import { FakeSession, fakeRow } from "../src/test/fake-session";
import type { EditStart } from "../src/views";

// The real expo-router with the real layout, item, form and camera screens; only the session and its platform parts are fakes.
const mockSession: { current: FakeSession | null } = { current: null };
jest.mock("../src/session", () => ({ MobileSession: jest.fn(() => mockSession.current) }));
jest.mock("../src/storage", () => ({ FileVaultStorage: jest.fn() }));
jest.mock("../src/platform/settings", () => ({ FileSettings: jest.fn() }));
jest.mock("../src/platform/expo-fs", () => ({ ExpoFs: jest.fn(() => ({ documentRoot: "file:///docs" })) }));
jest.mock("../src/platform/expo-secrets", () => ({ ExpoSecrets: jest.fn() }));
jest.mock("../src/platform/uptime", () => ({ uptime: () => 4242 }));
jest.mock("../src/platform/expo-clipboard", () => ({ createClipboardGuard: jest.fn(() => ({ copy: jest.fn(), onForeground: jest.fn(async () => {}), clearNow: jest.fn(async () => {}) })) }));
jest.mock("expo-device", () => ({ modelName: "Pixel 8" }));
jest.mock("expo-clipboard", () => ({ getStringAsync: jest.fn() }));
jest.mock("expo-image-picker", () => ({ launchImageLibraryAsync: jest.fn() }));

// The camera: the test plays the QR code it sees.
const mockCamera: { onScan: ((r: { data: string }) => void) | null } = { onScan: null };
jest.mock("expo-camera", () => ({
  scanFromURLAsync: jest.fn(),
  CameraView: ({ onBarcodeScanned }: { onBarcodeScanned: (r: { data: string }) => void }) => {
    mockCamera.onScan = onBarcodeScanned;
    return null;
  },
  useCameraPermissions: () => [{ granted: true, status: "granted", canAskAgain: true }, jest.fn()],
}));

const SECRET = "JBSWY3DPEHPK3PXP";
const TOTP = { secret: SECRET, algorithm: "SHA1" as const, digits: 6 as const, period: 30 };
jest.mock("@vault/core", () => ({
  parseTotpInput: (s: string) => (s.includes("JBSWY3DPEHPK3PXP") ? { secret: "JBSWY3DPEHPK3PXP", algorithm: "SHA1", digits: 6, period: 30 } : null),
  parseTotp: (s: string) => (s.includes("JBSWY3DPEHPK3PXP") ? { secret: "JBSWY3DPEHPK3PXP", algorithm: "SHA1", digits: 6, period: 30 } : null),
  toOtpauthUri: () => "otpauth://totp/x?secret=OTHER",
  newItemPayload: (x: unknown) => x,
}));

// The item screen re-renders on the save; under the React Compiler (on in jest.config.js, as in the app) it used to
// show the item as cached before the edit, without the 2FA code, until it was opened again.
it("shows the 2FA code on the item as soon as the form that scanned it saves and goes back", async () => {
  mockSession.current = new FakeSession({ phase: "unlocked", email: "a@b.nl" });
  const fake = mockSession.current;
  fake.rowData = [fakeRow("m", { name: "Mail", username: "jan" })];
  // Saving stores the edit and tells the screens, as the real session does.
  fake.saveItem.mockImplementation(async (_values: ItemFormValues, start?: EditStart) => {
    const old = fake.rowData.find((r) => r.id === start?.id)!;
    fake.rowData = fake.rowData.map((r) => (r.id === old.id ? { ...old, revision: old.revision + 1, payload: { ...old.payload, totp: TOTP } } : r));
    fake.changed();
    return old.id;
  });

  await renderRouter({
    _layout: RootLayout,
    unlock: () => <Text>unlock screen</Text>,
    "sign-in": () => <Text>sign-in screen</Text>,
    "(vault)/index": () => <Text>vault screen</Text>,
    "item/[id]": ItemScreen,
    "item/edit": ItemEditScreen,
    scan: ScanScreen,
    "self-test": () => <Text>self-test screen</Text>,
  });

  await act(() => router.push({ pathname: "/item/[id]", params: { id: "m", vault: "personal" } }));
  expect(screen.getByText("Mail")).toBeTruthy();
  expect(screen.queryByTestId("totp-code")).toBeNull();

  await fireEvent.press(screen.getByRole("button", { name: "Edit" }));
  await fireEvent.press(screen.getByRole("button", { name: "Scan QR code" }));
  await act(async () => mockCamera.onScan!({ data: `otpauth://totp/Mail:jan?secret=${SECRET}&issuer=Mail` }));
  expect(screen).toHavePathname("/item/edit");

  await fireEvent.press(screen.getByRole("button", { name: "Save" }));
  expect(fake.saveItem).toHaveBeenCalledWith(expect.objectContaining({ totp: expect.stringContaining(SECRET) }), expect.objectContaining({ id: "m" }));
  expect(screen).toHavePathname("/item/m");
  expect(await screen.findByText("123 456")).toBeTruthy();
});
