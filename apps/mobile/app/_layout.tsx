import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";

export default function RootLayout() {
  return (
    <>
      <Stack>
        <Stack.Screen name="index" options={{ headerShown: false }} />
        {/* The crypto self-test is a developer tool: release builds have no route to it. */}
        <Stack.Protected guard={__DEV__}>
          <Stack.Screen name="self-test" options={{ title: "Crypto self-test" }} />
        </Stack.Protected>
      </Stack>
      <StatusBar style="auto" />
    </>
  );
}
