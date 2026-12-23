import { requireNativeModule } from "expo";

export type NativeBiometricRead =
  | { ok: true; key: string }
  | { ok: false; reason: string };

/** The local Kotlin module (android/…/VaultKeystoreModule.kt). Keys cross as base64url. */
export interface VaultKeystoreModule {
  /** A strong (class 3) biometric is enrolled and usable. */
  available(): boolean;
  /** Stores `keyB64` behind a new strong-biometric Keystore key; shows the prompt. */
  set(userId: string, keyB64: string, title: string, negative: string): Promise<void>;
  /** Shows the prompt; never rejects for a prompt or key outcome. */
  read(userId: string, title: string, negative: string): Promise<NativeBiometricRead>;
  delete(userId: string): Promise<void>;
  /** Milliseconds since the phone started, sleep included. Nobody can set it, unlike the clock. */
  elapsedRealtime(): number;
}

export default requireNativeModule<VaultKeystoreModule>("VaultKeystore");
