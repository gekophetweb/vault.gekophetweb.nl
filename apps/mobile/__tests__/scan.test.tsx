import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";

import ScanScreen from "../app/scan";
import { CAMERA_REASON, CAMERA_REFUSED, listenForScan } from "../src/scan-channel";
import { FakeSession } from "../src/test/fake-session";
import { SessionProvider } from "../src/ui/session-context";

const mockBack = jest.fn();
let mockParams: { purpose?: string } = {};
jest.mock("expo-router", () => ({ useRouter: () => ({ back: mockBack, push: jest.fn() }), useLocalSearchParams: () => mockParams }));
const mockPermission = jest.fn();
const mockCamera: { props: { onBarcodeScanned: (r: { data: string }) => void; barcodeScannerSettings: unknown } | null } = { props: null };
jest.mock("expo-camera", () => ({
  useCameraPermissions: () => mockPermission(),
  scanFromURLAsync: jest.fn(),
  CameraView: (props: never) => {
    mockCamera.props = props;
    return null;
  },
}));
jest.mock("expo-image-picker", () => ({ launchImageLibraryAsync: jest.fn(async () => ({ canceled: true, assets: null })) }));
jest.mock("../src/platform/expo-fs", () => ({ ExpoFs: jest.fn(() => ({ remove: jest.fn(async () => {}) })) }));

async function setup() {
  const fake = new FakeSession({ phase: "unlocked" });
  await render(
    <SessionProvider session={fake.asSession()}>
      <ScanScreen />
    </SessionProvider>,
  );
  return fake;
}

let stopListening: () => void = () => {};
beforeEach(() => {
  jest.clearAllMocks();
  mockCamera.props = null;
  mockParams = {};
});
afterEach(() => stopListening());

describe("camera permission", () => {
  it("gives the reason first, and asks only when the user agrees, holding the auto-lock meanwhile", async () => {
    const request = jest.fn(async () => ({ granted: true }));
    mockPermission.mockReturnValue([{ granted: false, status: "undetermined", canAskAgain: true }, request]);
    const fake = await setup();
    expect(screen.getByText(`${CAMERA_REASON}.`)).toBeTruthy();
    expect(request).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByRole("button", { name: "Allow camera" }));
    expect(fake.holdForSystemUi).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(fake.release).toHaveBeenCalledTimes(1));
  });

  it("releases the hold when the permission dialog fails", async () => {
    mockPermission.mockReturnValue([{ granted: false, status: "undetermined", canAskAgain: true }, jest.fn(async () => Promise.reject(new Error("x")))]);
    const fake = await setup();
    await fireEvent.press(screen.getByRole("button", { name: "Allow camera" }));
    await waitFor(() => expect(fake.release).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("The camera permission could not be requested.")).toBeTruthy();
  });

  it("when refused says so and still offers a picture and the way back", async () => {
    mockPermission.mockReturnValue([{ granted: false, status: "denied", canAskAgain: false }, jest.fn()]);
    await setup();
    expect(screen.getByText(CAMERA_REFUSED)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Allow camera" })).toBeNull();
    expect(screen.getByRole("button", { name: "Pick a picture" })).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Back" }));
    expect(mockBack).toHaveBeenCalled();
  });
});

describe("scanning", () => {
  beforeEach(() => mockPermission.mockReturnValue([{ granted: true, status: "granted", canAskAgain: true }, jest.fn()]));

  it("looks for QR codes only", async () => {
    await setup();
    expect(mockCamera.props?.barcodeScannerSettings).toEqual({ barcodeTypes: ["qr"] });
  });

  it("hands a scanned code to the form and closes", async () => {
    const got = jest.fn(() => ({ ok: true as const }));
    stopListening = listenForScan(got);
    await setup();
    await act(async () => mockCamera.props!.onBarcodeScanned({ data: "otpauth://totp/x?secret=ABC" }));
    expect(got).toHaveBeenCalledWith("otpauth://totp/x?secret=ABC");
    expect(mockBack).toHaveBeenCalled();
  });

  it("shows why a code was refused, keeps scanning, and does not ask again about the same code", async () => {
    const got = jest.fn(() => ({ ok: false as const, message: "This QR code is not a 2FA setup code" }));
    stopListening = listenForScan(got);
    await setup();
    await act(async () => mockCamera.props!.onBarcodeScanned({ data: "https://example.com" }));
    await act(async () => mockCamera.props!.onBarcodeScanned({ data: "https://example.com" }));
    expect(screen.getByText("This QR code is not a 2FA setup code")).toBeTruthy();
    expect(got).toHaveBeenCalledTimes(1);
    expect(mockBack).not.toHaveBeenCalled();
  });
});

describe("scanning the other device's safety-number QR code", () => {
  it("says what the camera is for before asking", async () => {
    mockParams = { purpose: "check" };
    mockPermission.mockReturnValue([{ granted: false, status: "undetermined", canAskAgain: true }, jest.fn()]);
    await setup();
    expect(screen.getByText("To scan the QR code the other device shows you.")).toBeTruthy();
  });

  it("tells what to point the camera at", async () => {
    mockParams = { purpose: "check" };
    mockPermission.mockReturnValue([{ granted: true }, jest.fn()]);
    await setup();
    expect(screen.getByText("Point the camera at the QR code on the other device.")).toBeTruthy();
  });
});
