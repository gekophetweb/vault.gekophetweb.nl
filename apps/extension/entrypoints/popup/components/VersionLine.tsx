import { APP_VERSION } from "../../../src/version";

/** "Version x.y.z", small and quiet, for the bottom of the sign-in, unlock and settings screens. */
export function VersionLine() {
  return <p className="version">{`Version ${APP_VERSION}`}</p>;
}
