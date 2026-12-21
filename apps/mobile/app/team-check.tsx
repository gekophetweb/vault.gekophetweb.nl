import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { Text } from "react-native";
import { listenForScan } from "../src/scan-channel";
import type { TeamCheck } from "../src/vault-data";
import { WRONG_ENTRY } from "../src/views";
import { Button, ErrorText, Field, Heading, Hint, Screen } from "../src/ui/components";
import { describeError } from "../src/ui/errors";
import { useSession } from "../src/ui/session-context";
import { SIZES, useTheme } from "../src/ui/theme";

/**
 * The member's safety-number check with an admin of a team (design §5.4). Shows this device's 12 groups (for the
 * admin to compare) and asks for the few groups the admin reads out, or takes a scan of the QR code on the admin's
 * device. Passing is only by the right digits or a matching QR code: there is no "they match" button. A miss asks
 * for more groups. The own number and the inputs are two steps, never on screen together, so the digits typed
 * can't be copied from this screen.
 *
 * With `reconfirm`: the user's side of an admin's re-confirm after the user's account key changed. The user picks the
 * admin (at once when there is one) and shows them their code; the admin's device adds the new key, nothing is
 * trusted here.
 */
export default function TeamCheckScreen() {
  const { session } = useSession();
  const router = useRouter();
  const t = useTheme();
  const { team, reconfirm } = useLocalSearchParams<{ team?: string; reconfirm?: string }>();
  const [check, setCheck] = useState<TeamCheck | null>(null);
  // A re-confirm with more than one admin: who to check with, before the check starts.
  const [admins, setAdmins] = useState<{ userId: string; label: string }[] | null>(null);
  const [ask, setAsk] = useState<readonly number[]>([]);
  const [typed, setTyped] = useState<string[]>([]);
  const [missed, setMissed] = useState(false);
  const [passed, setPassed] = useState(false);
  // "read": this device's number is shown for the admin; "type": the inputs for theirs, without it.
  const [step, setStep] = useState<"read" | "type">("read");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const working = useRef(false);

  const live = useRef(true);
  const begin = (start: Promise<TeamCheck>) =>
    start.then(
      (c) => {
        if (!live.current) return;
        setCheck(c);
        setAsk([...c.ask]);
        setTyped(c.ask.map(() => ""));
      },
      (e: unknown) => live.current && setError(describeError(e)),
    );

  useEffect(() => {
    live.current = true;
    if (!reconfirm) {
      void begin(session.startTeamCheck(team ?? ""));
    } else {
      session.reconfirmAdmins(team ?? "").then(
        (list) => {
          if (!live.current) return;
          if (list.length === 1) void begin(session.startReconfirmCheck(team ?? "", list[0]!.userId));
          else setAdmins(list);
        },
        (e: unknown) => live.current && setError(describeError(e)),
      );
    }
    return () => {
      live.current = false;
    };
    // `begin` only sets state: the check starts once per team.
  }, [session, team, reconfirm]);

  /** Runs one attempt (typed digits or a scan); a miss shows the groups the session now asks for. */
  const attempt = async (run: (c: TeamCheck) => Promise<boolean>) => {
    if (!check || working.current || passed) return;
    working.current = true;
    setBusy(true);
    setError(null);
    try {
      if (await run(check)) {
        setPassed(true);
        setMissed(false);
      } else {
        setMissed(true);
        setStep("type");
        setAsk([...check.ask]);
        setTyped(check.ask.map(() => ""));
      }
    } catch (e) {
      setError(describeError(e));
    } finally {
      working.current = false;
      setBusy(false);
    }
  };

  // A QR code scanned by the camera screen on top of this one.
  const scanRef = useRef((text: string) => void attempt((c) => c.submitQr(text)));
  scanRef.current = (text: string) => void attempt((c) => c.submitQr(text));
  useEffect(() => listenForScan((text) => (scanRef.current(text), { ok: true })), []);

  const ready = check !== null && typed.length > 0 && typed.every((v) => v.trim() !== "");

  return (
    <Screen>
      <Heading>{check ? `Check with ${check.adminLabel}` : "Check with an admin"}</Heading>
      {error && <ErrorText>{error}</ErrorText>}
      {!check && admins?.length === 0 && <Hint>No admin of this team can check your new key from here yet.</Hint>}
      {!check &&
        admins?.map((a) => (
          <Button
            key={a.userId}
            title={`Check with ${a.label}`}
            primary
            onPress={() => {
              setAdmins(null);
              void begin(session.startReconfirmCheck(team ?? "", a.userId));
            }}
          />
        ))}
      {check && (
        <>
          {check.warning && <ErrorText>{check.warning}</ErrorText>}
          {check.reconfirm ? (
            <Hint>{check.adminLabel} checks again on their device. When the number matches there, your new key goes into the team.</Hint>
          ) : (
            <Hint>When the number matches, {check.adminLabel} becomes the admin you trust to say who is in this team.</Hint>
          )}
          <Hint>Checking the number makes sure nobody sits between the two of you. Do it over a call or in person.</Hint>
          {(passed || step === "read") && (
            <>
              <Hint>Read them your code:</Hint>
              {check.groups.map((g, i) => (
            <Text key={i} accessibilityLabel={`Your group ${i + 1}`} style={{ color: t.ink, fontSize: SIZES.h2, fontFamily: "monospace" }}>
              {g}
            </Text>
              ))}
            </>
          )}
          {passed ? (
            <>
              <Text accessibilityRole="alert" style={{ color: t.ink, fontSize: SIZES.text, fontWeight: "600" }}>
                Checked: the number matches.
              </Text>
              <Button title="Done" primary onPress={() => router.back()} />
            </>
          ) : step === "read" ? (
            <Button title="Next: type their groups" primary onPress={() => setStep("type")} />
          ) : (
            <>
              <Hint>Ask them to read you these groups of their code, and type them:</Hint>
              {ask.map((g, i) => (
                <Field
                  key={g}
                  label={`Group ${g + 1}`}
                  mono
                  value={typed[i] ?? ""}
                  onChangeText={(v) => setTyped((cur) => cur.map((x, j) => (j === i ? v : x)))}
                  keyboardType="number-pad"
                  maxLength={9}
                />
              ))}
              {missed && <ErrorText>{WRONG_ENTRY}</ErrorText>}
              <Button
                title="Check"
                primary
                busy={busy}
                disabled={!ready}
                onPress={() => void attempt((c) => c.submit(typed.map((v) => v.replace(/\s/g, ""))))}
              />
              <Button title="Scan their QR code" disabled={busy} onPress={() => router.push({ pathname: "/scan", params: { purpose: "check" } })} />
              <Button
                title="Show my number again"
                disabled={busy}
                onPress={() => {
                  setTyped(ask.map(() => ""));
                  setStep("read");
                }}
              />
            </>
          )}
        </>
      )}
      {!passed && <Button title="Cancel" onPress={() => router.back()} />}
    </Screen>
  );
}
