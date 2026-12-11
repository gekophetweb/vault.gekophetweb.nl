import Constants from "expo-constants";
import { Hint } from "./components";

/** "Version x.y.z" from app.config.ts, as a quiet hint for the sign-in, unlock and settings screens. */
export function VersionHint() {
  return <Hint>{`Version ${Constants.expoConfig?.version ?? "unknown"}`}</Hint>;
}
