import { fireEvent, render, screen, waitFor } from "@testing-library/react-native";

import { FakeSession, fakeGuard } from "../src/test/fake-session";
import { ClipboardProvider } from "../src/ui/clipboard-context";
import { Generator } from "../src/ui/Generator";
import { SessionProvider } from "../src/ui/session-context";

// Jest cannot load @vault/core: the four generator functions are stand-ins that show which options they got
// (the real ones run in src/generator.test.ts).
let counter = 0;
const mockPassword = jest.fn((o: { length: number }) => `pw${++counter}-${o.length}`);
const mockPassphrase = jest.fn((o: { words: number; separator: string }) => `phrase${++counter}${o.separator}${o.words}`);
jest.mock("@vault/core", () => ({
  generatePassword: (o: { length: number }) => mockPassword(o),
  generatePassphrase: (o: { words: number; separator: string }) => mockPassphrase(o),
  passwordEntropy: (o: { length: number }) => o.length * 5,
  passphraseEntropy: (o: { words: number }) => o.words * 12.9,
}));

async function setup(prepare: (fake: FakeSession) => void = () => {}, onUse?: (v: string) => void) {
  const fake = new FakeSession({ phase: "unlocked" });
  prepare(fake);
  const guard = fakeGuard();
  const view = await render(
    <SessionProvider session={fake.asSession()}>
      <ClipboardProvider guard={guard as never}>
        <Generator {...(onUse ? { onUse } : {})} />
      </ClipboardProvider>
    </SessionProvider>,
  );
  await screen.findByTestId("generated");
  return { fake, guard, ...view };
}

const lastSaved = (fake: FakeSession) => fake.saveGeneratorSettings.mock.calls.at(-1)![0];

beforeEach(() => {
  counter = 0;
  mockPassword.mockClear();
  mockPassphrase.mockClear();
});

describe("Generator: random characters", () => {
  it("starts on the saved options and shows the value and its entropy", async () => {
    await setup();
    expect(screen.getByTestId("generated").props.children).toBe("pw1-20");
    expect(screen.getByText("About 100 bits of entropy")).toBeTruthy();
    expect(screen.getByText("Length 20")).toBeTruthy();
    for (const label of ["A–Z", "a–z", "0–9", "Symbols"]) expect(screen.getByRole("switch", { name: label }).props.value).toBe(true);
    expect(screen.getByRole("switch", { name: "Skip look-alikes (0 O 1 l I)" }).props.value).toBe(false);
    expect(screen.getByText("At least 1 of each kind")).toBeTruthy();
  });

  it("changes the length, makes a new value and saves the options", async () => {
    const { fake } = await setup();
    await fireEvent.press(screen.getByRole("button", { name: "Longer by 1" }));
    expect(screen.getByText("Length 21")).toBeTruthy();
    expect(screen.getByTestId("generated").props.children).toBe("pw2-21");
    await fireEvent.press(screen.getByRole("button", { name: "Shorter by 10" }));
    expect(lastSaved(fake).password.length).toBe(11);
    await fireEvent.press(screen.getByRole("button", { name: "Shorter by 10" }));
    await fireEvent.press(screen.getByRole("button", { name: "Shorter by 10" }));
    expect(screen.getByText("Length 8")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Longer by 10" }));
    expect(screen.getByText("Length 18")).toBeTruthy();
  });

  it("stops at 128", async () => {
    await setup((f) => (f.generator = { ...f.generator, password: { ...f.generator.password, length: 125 } }));
    await fireEvent.press(screen.getByRole("button", { name: "Longer by 10" }));
    expect(screen.getByText("Length 128")).toBeTruthy();
  });

  it("switches each set, the look-alikes and the minimum, and saves them", async () => {
    const { fake } = await setup();
    await fireEvent(screen.getByRole("switch", { name: "A–Z" }), "valueChange", false);
    expect(lastSaved(fake).password.upper).toBe(false);
    await fireEvent(screen.getByRole("switch", { name: "Symbols" }), "valueChange", false);
    expect(lastSaved(fake).password.symbols).toBe(false);
    await fireEvent(screen.getByRole("switch", { name: "Skip look-alikes (0 O 1 l I)" }), "valueChange", true);
    expect(lastSaved(fake).password.avoidAmbiguous).toBe(true);
    await fireEvent.press(screen.getByRole("button", { name: "More of each kind" }));
    expect(screen.getByText("At least 2 of each kind")).toBeTruthy();
    expect(lastSaved(fake).password.minPerSet).toBe(2);
    for (let i = 0; i < 12; i++) await fireEvent.press(screen.getByRole("button", { name: "Fewer of each kind" }));
    expect(screen.getByText("At least 0 of each kind")).toBeTruthy();
    for (let i = 0; i < 12; i++) await fireEvent.press(screen.getByRole("button", { name: "More of each kind" }));
    expect(screen.getByText("At least 10 of each kind")).toBeTruthy();
  });

  it("makes a new value on Regenerate without saving", async () => {
    const { fake } = await setup();
    await fireEvent.press(screen.getByRole("button", { name: "Regenerate" }));
    expect(screen.getByTestId("generated").props.children).toBe("pw2-20");
    expect(fake.saveGeneratorSettings).not.toHaveBeenCalled();
  });

  it("says why no value can be made", async () => {
    mockPassword.mockImplementationOnce(() => {
      throw new Error("pick at least one kind of character");
    });
    const { guard } = await setup();
    expect(screen.getByText("pick at least one kind of character")).toBeTruthy();
    expect(screen.getByTestId("generated").props.children).toBe("");
    expect(screen.getByRole("button", { name: "Copy password" }).props.accessibilityState.disabled).toBe(true);
    expect(guard.copy).not.toHaveBeenCalled();
  });

  it("copies the value as a secret", async () => {
    const { guard } = await setup();
    await fireEvent.press(screen.getByRole("button", { name: "Copy password" }));
    await waitFor(() => expect(guard.copy).toHaveBeenCalledWith("pw1-20", true));
  });

  it("cannot be selected: the guarded Copy button is the only way to copy it", async () => {
    await setup();
    expect(screen.getByTestId("generated").props.selectable).toBeFalsy();
  });
});

describe("Generator: passphrase", () => {
  it("switches kind and saves it", async () => {
    const { fake } = await setup();
    await fireEvent.press(screen.getByRole("radio", { name: "Passphrase" }));
    expect(lastSaved(fake).mode).toBe("passphrase");
    expect(screen.getByTestId("generated").props.children).toBe("phrase2-5");
    expect(screen.getByText("Words 5")).toBeTruthy();
    expect(screen.queryByText(/Length/)).toBeNull();
    expect(screen.getByRole("radio", { name: "Passphrase" }).props.accessibilityState.checked).toBe(true);
  });

  it("changes words, separator, capitals and number", async () => {
    const { fake } = await setup((f) => (f.generator = { ...f.generator, mode: "passphrase" }));
    await fireEvent.press(screen.getByRole("button", { name: "More words" }));
    expect(screen.getByText("Words 6")).toBeTruthy();
    for (let i = 0; i < 6; i++) await fireEvent.press(screen.getByRole("button", { name: "More words" }));
    expect(screen.getByText("Words 10")).toBeTruthy();
    for (let i = 0; i < 9; i++) await fireEvent.press(screen.getByRole("button", { name: "Fewer words" }));
    expect(screen.getByText("Words 3")).toBeTruthy();

    for (const label of ["hyphen -", "space", "period .", "underscore _", "none"]) expect(screen.getByRole("radio", { name: label })).toBeTruthy();
    await fireEvent.press(screen.getByRole("radio", { name: "period ." }));
    expect(lastSaved(fake).passphrase.separator).toBe(".");
    await fireEvent.press(screen.getByRole("radio", { name: "none" }));
    expect(lastSaved(fake).passphrase.separator).toBe("");
    expect(screen.getByRole("radio", { name: "none" }).props.accessibilityState.checked).toBe(true);

    await fireEvent(screen.getByRole("switch", { name: "Capitalize" }), "valueChange", true);
    await fireEvent(screen.getByRole("switch", { name: "Add a number" }), "valueChange", true);
    expect(lastSaved(fake).passphrase).toEqual({ words: 3, separator: "", capitalize: true, includeNumber: true });
  });
});

describe("Generator: remembered options", () => {
  it("restores the last options on the next mount", async () => {
    const first = await setup();
    await fireEvent.press(screen.getByRole("button", { name: "Longer by 10" }));
    await fireEvent(screen.getByRole("switch", { name: "Symbols" }), "valueChange", false);
    const saved = first.fake.generator;
    await first.unmount();

    await setup((f) => (f.generator = saved));
    expect(screen.getByText("Length 30")).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Symbols" }).props.value).toBe(false);
    expect(screen.getByTestId("generated").props.children).toBe("pw4-30");
  });
});

describe("Generator: use this password", () => {
  it("has no such button unless the form opened it", async () => {
    await setup();
    expect(screen.queryByRole("button", { name: "Use this password" })).toBeNull();
  });

  it("hands the shown value back", async () => {
    const onUse = jest.fn();
    await setup(() => {}, onUse);
    await fireEvent.press(screen.getByRole("button", { name: "Regenerate" }));
    const shown = screen.getByTestId("generated").props.children;
    await fireEvent.press(screen.getByRole("button", { name: "Use this password" }));
    expect(onUse).toHaveBeenCalledTimes(1);
    expect(onUse).toHaveBeenCalledWith(shown);
    expect(shown).toBe("pw2-20");
  });

  it("is off when there is no value", async () => {
    mockPassword.mockImplementationOnce(() => {
      throw new Error("nothing to pick from");
    });
    await setup(() => {}, jest.fn());
    expect(screen.getByRole("button", { name: "Use this password" }).props.accessibilityState.disabled).toBe(true);
  });
});
