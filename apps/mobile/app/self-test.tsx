import { useState } from "react";
import { ActivityIndicator, Button, ScrollView, StyleSheet, Text, View } from "react-native";

import { runVectors, type VectorResult } from "../src/selftest/vectors";

type Run = { results: VectorResult[]; ms: number };

// Runs the shared crypto vectors on this device. Only routed in development builds (see _layout.tsx).
export default function SelfTestScreen() {
  const [running, setRunning] = useState(false);
  const [run, setRun] = useState<Run | null>(null);
  const [crash, setCrash] = useState<string | null>(null);

  async function start() {
    setRunning(true);
    setRun(null);
    setCrash(null);
    try {
      const t0 = performance.now();
      const results = await runVectors();
      setRun({ results, ms: performance.now() - t0 });
    } catch (e) {
      // runVectors reports failing vectors itself; this is the harness breaking (e.g. a missing native module).
      setCrash(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
    }
  }

  const failures = run?.results.filter((r) => !r.ok) ?? [];
  const kdfMs = run?.results.filter((r) => r.suite === "kdf").reduce((sum, r) => sum + r.ms, 0) ?? 0;

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Button title="Run" onPress={start} disabled={running} testID="selftest-run" />
      {running && <ActivityIndicator />}
      {crash !== null && (
        <Text testID="selftest-crash" style={styles.failure}>
          Run failed: {crash}
        </Text>
      )}
      {run && (
        <View style={styles.result}>
          <Text testID="selftest-summary" style={styles.summary}>
            {run.results.length - failures.length} passed, {failures.length} failed
          </Text>
          <Text testID="selftest-timing">
            {(run.ms / 1000).toFixed(2)} s total, KDF vectors {(kdfMs / 1000).toFixed(2)} s
          </Text>
          {failures.map((f) => (
            <Text key={`${f.suite}-${f.index}`} style={styles.failure}>
              {f.suite} #{f.index}: {f.error}
            </Text>
          ))}
        </View>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { padding: 24, gap: 16 },
  result: { gap: 8 },
  summary: { fontSize: 18, fontWeight: "600" },
  failure: { color: "#C62828" },
});
