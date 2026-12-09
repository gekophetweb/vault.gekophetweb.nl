import type { FeedbackType } from "@vault/api-client";
import Constants from "expo-constants";
import { useRouter } from "expo-router";
import { useState } from "react";
import { Linking, Platform, Pressable, ScrollView, Text, View } from "react-native";
import { FEEDBACK_BODY_MAX, FEEDBACK_KINDS, FEEDBACK_TITLE_MAX, PLAINTEXT_WARNING, feedbackContext } from "../src/feedback";
import { Button, ErrorText, Field, Heading, Hint, LinkText, Notice } from "../src/ui/components";
import { describeError } from "../src/ui/errors";
import { useSession } from "../src/ui/session-context";
import { SIZES, useTheme } from "../src/ui/theme";
import { webAppUrl } from "../src/ui/web-links";

/**
 * A new feedback thread, as on the web: a bug or a feature request, a title and a message. Feedback is not
 * end-to-end encrypted, hence the warning; replies are read on the web.
 */
export default function FeedbackScreen() {
  const { session, state } = useSession();
  const router = useRouter();
  const t = useTheme();
  const [type, setType] = useState<FeedbackType>("bug");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);

  const context = feedbackContext(Constants.expoConfig?.version ?? "unknown", `Android ${Platform.Version}`);
  const ready = title.trim() !== "" && body.trim() !== "";

  const send = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    try {
      await session.sendFeedback({ type, title: title.trim(), body: body.trim(), ...(type === "bug" ? { context } : {}) });
      setSent(true);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  if (sent) {
    return (
      <ScrollView style={{ backgroundColor: t.bg }} contentContainerStyle={{ padding: 16, gap: 16 }}>
        <Heading>Thanks, your feedback was sent</Heading>
        <Hint>Replies show up on the web, under Feedback.</Hint>
        <LinkText title="Open feedback on the web" onPress={() => void Linking.openURL(webAppUrl(state.server, "feedback")).catch(() => undefined)} />
        <Button title="Done" primary onPress={() => router.back()} />
      </ScrollView>
    );
  }

  return (
    <ScrollView style={{ backgroundColor: t.bg }} contentContainerStyle={{ padding: 16, gap: 16 }} keyboardShouldPersistTaps="handled">
      <View style={{ gap: 4 }}>
        <Text style={{ color: t.ink, fontSize: SIZES.small, fontWeight: "600" }}>Kind</Text>
        <View accessibilityRole="radiogroup" accessibilityLabel="Kind" style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {FEEDBACK_KINDS.map((k) => {
            const on = k.id === type;
            return (
              <Pressable
                key={k.id}
                accessibilityRole="radio"
                accessibilityLabel={k.name}
                accessibilityState={{ checked: on }}
                onPress={() => setType(k.id)}
                style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 14, borderRadius: SIZES.r, borderWidth: 1.5, borderColor: on ? t.accent : t.line, backgroundColor: on ? t.accentSoft : t.surface }}
              >
                <Text style={{ color: t.ink, fontSize: SIZES.text, fontWeight: on ? "700" : "400" }}>{k.name}</Text>
              </Pressable>
            );
          })}
        </View>
      </View>
      <Field label="Title" value={title} onChangeText={setTitle} maxLength={FEEDBACK_TITLE_MAX} autoCapitalize="sentences" />
      <Notice>{PLAINTEXT_WARNING}</Notice>
      <Field label="Message" value={body} onChangeText={setBody} maxLength={FEEDBACK_BODY_MAX} multiline autoCapitalize="sentences" />
      {type === "bug" && <Hint>{`Sent with it: Vault for Android ${context.appVersion}, ${context.userAgent}.`}</Hint>}
      {error && <ErrorText>{error}</ErrorText>}
      <Button title="Send feedback" primary busy={busy} disabled={!ready} onPress={() => void send()} />
      <Button title="Cancel" onPress={() => router.back()} />
    </ScrollView>
  );
}
