import { CameraView, useCameraPermissions } from "expo-camera";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useRef, useState } from "react";
import { Text, View } from "react-native";
import { CAMERA_REASON, CAMERA_REFUSED, CHECK_CAMERA_REASON, deliverScan } from "../src/scan-channel";
import { Button, ErrorText, Heading, Hint } from "../src/ui/components";
import { pickQrFromPicture } from "../src/ui/qr-picture";
import { useSession } from "../src/ui/session-context";
import { SIZES, useTheme } from "../src/ui/theme";

/**
 * Scans the 2FA QR code a site shows (spec §8.5), or with `purpose=check` the safety-number QR code on the other
 * device of a team check. The screen under this one takes the code.
 */
export default function ScanScreen() {
  const { session } = useSession();
  const router = useRouter();
  const t = useTheme();
  const { purpose } = useLocalSearchParams<{ purpose?: string }>();
  const check = purpose === "check";
  const [permission, request] = useCameraPermissions();
  const [message, setMessage] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const last = useRef<string | null>(null);

  const ask = async () => {
    if (asking) return;
    setAsking(true);
    // The permission dialog takes the app to the background: the auto-lock clock stays still until it is answered.
    const release = session.holdForSystemUi();
    try {
      await request();
    } catch {
      setMessage("The camera permission could not be requested.");
    } finally {
      release();
      setAsking(false);
    }
  };

  const onScanned = (text: string) => {
    if (text === last.current) return;
    last.current = text;
    const answer = deliverScan(text);
    if (answer?.ok) router.back();
    else setMessage(answer ? answer.message : "This form was closed.");
  };

  const pick = async () => {
    const r = await pickQrFromPicture(session);
    if (r.kind === "found") onScanned(r.text);
    else if (r.kind === "none") setMessage("No QR code was found in that picture.");
  };

  if (!permission) return <View style={{ flex: 1, backgroundColor: t.bg }} />;

  if (!permission.granted) {
    const refused = permission.status === "denied" && !asking;
    return (
      <View style={{ flex: 1, padding: 24, gap: 16, justifyContent: "center", backgroundColor: t.bg }}>
        <Heading>Scan QR code</Heading>
        {refused ? <ErrorText>{CAMERA_REFUSED}</ErrorText> : <Text style={{ color: t.ink, fontSize: SIZES.text }}>{check ? CHECK_CAMERA_REASON : `${CAMERA_REASON}.`}</Text>}
        {(!refused || permission.canAskAgain) && <Button title="Allow camera" primary busy={asking} onPress={() => void ask()} />}
        <Button title="Pick a picture" onPress={() => void pick()} />
        {message && <ErrorText>{message}</ErrorText>}
        <Button title="Back" onPress={() => router.back()} />
      </View>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: "#000" }}>
      <CameraView style={{ flex: 1 }} facing="back" barcodeScannerSettings={{ barcodeTypes: ["qr"] }} onBarcodeScanned={(r) => onScanned(r.data)} />
      <View style={{ gap: 12, padding: 16, backgroundColor: t.bg }}>
        <Hint>{check ? "Point the camera at the QR code on the other device." : "Point the camera at the QR code the site shows."}</Hint>
        {message && <ErrorText>{message}</ErrorText>}
        <Button title="Back" onPress={() => router.back()} />
      </View>
    </View>
  );
}
