import { useEffect, useRef, useState } from "react";
import { Linking, Pressable, StyleSheet, Text, View } from "react-native";
import { Button, ErrorText, Field, Heading, Hint, LinkText, Notice, Screen } from "../src/ui/components";
import { describeError } from "../src/ui/errors";
import { useSession } from "../src/ui/session-context";
import { VersionHint } from "../src/ui/VersionHint";
import { SIZES, useTheme } from "../src/ui/theme";
import { currentRegion, useRegions } from "../src/ui/use-regions";
import { webAppUrl } from "../src/ui/web-links";
import type { KeyChangeAnswer } from "@vault/vault-client";
import { KEY_WENT_BACK, OLD_PASSWORD_NEEDED, PASSWORD_PER_SERVER } from "../src/key-question";

export default function SignInScreen() {
  const { state, session } = useSession();
  const { server, notice, totpRequired } = state;
  const [email, setEmail] = useState("");
  const [pw, setPw] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The vault's encryption key changed in a way the user has to say something about first (the error says what).
  const [question, setQuestion] = useState<string | null>(null);
  const [answer, setAnswer] = useState<KeyChangeAnswer>({});
  // An answer belongs to the account it was asked about.
  const changeEmail = (v: string) => {
    setEmail(v);
    setQuestion(null);
    setAnswer({});
  };
  // A ref, not `busy`: the button and onSubmitEditing can fire in the same tick, before a re-render.
  const working = useRef(false);

  const submit = async () => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError(null);
    try {
      if (totpRequired) {
        await session.submitTotp(code.trim());
        setCode("");
      } else {
        await session.signIn(email.trim(), pw, ...(question ? [answer] : []));
      }
      setPw("");
    } catch (e) {
      const code = (e as { code?: unknown }).code;
      if (code === KEY_WENT_BACK || code === OLD_PASSWORD_NEEDED) setQuestion(code);
      setError(describeError(e));
    } finally {
      working.current = false;
      setBusy(false);
    }
  };

  const startOver = async () => {
    if (working.current) return;
    working.current = true;
    setError(null);
    setCode("");
    try {
      await session.cancelSignIn();
    } catch (e) {
      setError(describeError(e));
    } finally {
      working.current = false;
    }
  };

  return (
    <Screen>
      <Heading>{totpRequired ? "Two-step verification" : "Sign in"}</Heading>
      {notice && <Notice>{notice}</Notice>}
      {!totpRequired && <RegionSelect disabled={busy} />}
      {totpRequired ? (
        <Field
          label="2FA code"
          mono
          keyboardType="number-pad"
          autoComplete="one-time-code"
          textContentType="oneTimeCode"
          autoFocus
          maxLength={10}
          value={code}
          onChangeText={setCode}
          onSubmitEditing={() => void submit()}
        />
      ) : (
        <>
          <Field label="Email" keyboardType="email-address" autoComplete="email" textContentType="emailAddress" value={email} onChangeText={changeEmail} />
          <Field
            label="Master password"
            secureTextEntry
            autoComplete="current-password"
            textContentType="password"
            value={pw}
            onChangeText={setPw}
            onSubmitEditing={() => void submit()}
          />
          <Hint>{PASSWORD_PER_SERVER}</Hint>
          {question === KEY_WENT_BACK && (
            <Check
              label="I restored the server from a backup. Use that key."
              checked={answer.olderKey === true}
              onChange={(olderKey) => setAnswer({ ...answer, olderKey })}
            />
          )}
          {question === OLD_PASSWORD_NEEDED && (
            <>
              <Field
                label="Master password you used here before"
                secureTextEntry
                autoComplete="off"
                value={answer.previousPassword ?? ""}
                onChangeText={(previousPassword) => setAnswer({ ...answer, previousPassword })}
              />
              <Check
                label="I don't have it. Delete what this device kept from before."
                checked={answer.discardChanges === true}
                onChange={(discardChanges) => setAnswer({ ...answer, discardChanges })}
              />
            </>
          )}
        </>
      )}
      {error && <ErrorText>{error}</ErrorText>}
      {busy && !totpRequired && <Hint>This takes a few seconds: your password is stretched on this phone.</Hint>}
      <Button title={totpRequired ? "Verify" : "Sign in"} primary busy={busy} onPress={() => void submit()} />
      {totpRequired && <Button title="Start over" disabled={busy} onPress={() => void startOver()} />}
      <View style={styles.links}>
        <LinkText title="Create an account" onPress={() => void Linking.openURL(webAppUrl(server, "register"))} />
        <LinkText title="Forgot password" onPress={() => void Linking.openURL(webAppUrl(server, "recover"))} />
      </View>
      <Advanced />
      <VersionHint />
    </Screen>
  );
}

function Check({ label, checked, onChange }: { label: string; checked: boolean; onChange: (on: boolean) => void }) {
  const t = useTheme();
  return (
    <Pressable accessibilityRole="checkbox" accessibilityLabel={label} accessibilityState={{ checked }} onPress={() => onChange(!checked)} hitSlop={8}>
      <Text style={{ color: t.ink, fontSize: SIZES.text }}>{`${checked ? "☑" : "☐"} ${label}`}</Text>
    </Pressable>
  );
}

/**
 * "Region": picking one points the app at that region's address (accounts are separate per region),
 * dropping a login waiting for its 2FA code. Hidden without a list of two or more regions that holds
 * the current server.
 */
function RegionSelect({ disabled }: { disabled: boolean }) {
  const { state, session } = useSession();
  const t = useTheme();
  const info = useRegions(session, state.server);
  const current = currentRegion(info, state.server);
  const [error, setError] = useState<string | null>(null);
  const switching = useRef(false);
  if (!info || !current) return null;

  const pick = async (id: string) => {
    const to = info.regions.find((r) => r.id === id);
    if (!to || to.id === current.id || switching.current) return;
    switching.current = true;
    setError(null);
    try {
      await session.setServer(to.origin);
    } catch (e) {
      setError(describeError(e));
    } finally {
      switching.current = false;
    }
  };

  return (
    <View style={{ gap: 6 }} accessibilityRole="radiogroup">
      <Text style={{ color: t.ink, fontSize: SIZES.small, fontWeight: "600" }}>Region</Text>
      <View style={styles.regions}>
        {info.regions.map((r) => {
          const selected = r.id === current.id;
          return (
            <Pressable
              key={r.id}
              accessibilityRole="radio"
              accessibilityLabel={r.name}
              accessibilityState={{ checked: selected, disabled }}
              disabled={disabled}
              onPress={() => void pick(r.id)}
              style={[styles.chip, { borderColor: selected ? t.accent : t.line, backgroundColor: selected ? t.accentSoft : t.surface }]}
            >
              <Text style={{ color: t.ink, fontSize: SIZES.text, fontWeight: selected ? "600" : "400" }}>{r.name}</Text>
            </Pressable>
          );
        })}
      </View>
      {error && <ErrorText>{error}</ErrorText>}
    </View>
  );
}

/** A fold with the server address, for a self-hosted server. */
function Advanced() {
  const { state, session } = useSession();
  const t = useTheme();
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState(state.server);
  const [error, setError] = useState<string | null>(null);
  const saving = useRef(false);

  // The server changes from outside too (the region picker): the field shows the current one, not the first.
  useEffect(() => {
    setInput(state.server);
    setError(null);
  }, [state.server]);

  const save = async () => {
    if (saving.current) return;
    saving.current = true;
    setError(null);
    try {
      await session.setServer(input);
      setInput(session.state().server);
    } catch (e) {
      setError(describeError(e));
    } finally {
      saving.current = false;
    }
  };

  return (
    <View style={{ gap: 12 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Advanced"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((o) => !o)}
        hitSlop={8}
      >
        <Text style={{ color: t.ink2, fontSize: SIZES.text }}>{open ? "▾ Advanced" : "▸ Advanced"}</Text>
      </Pressable>
      {open && (
        <>
          <Field label="Server address" keyboardType="url" value={input} onChangeText={setInput} />
          {error && <ErrorText>{error}</ErrorText>}
          <Button title="Save server" onPress={() => void save()} />
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  links: { gap: 12, alignItems: "flex-start" },
  regions: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  chip: { borderWidth: 1.5, borderRadius: SIZES.rSmall, paddingHorizontal: 14, paddingVertical: 10, minHeight: 44, justifyContent: "center" },
});
