# Android app

The phone app lives in `apps/mobile`: Expo (React Native, Expo Router, TypeScript). It has the same
vault as the web app and the browser extension: sign in, unlock, browse, add and edit items, TOTP codes,
the generator, sync. Design: [docs/superpowers/specs/2026-12-05-android-app-design.md](superpowers/specs/2026-12-05-android-app-design.md).

The Android SDK and emulator do not fit in Docker on Windows, so building the phone app is the one
exception to "everything in Docker". The server side stays in Docker.

## Prerequisites (on the host)

- Node 22 and pnpm (`corepack enable`).
- Android Studio with an Android SDK and an emulator (an `x86_64` image), or a phone with USB debugging.
  `ANDROID_HOME` must point at the SDK.
- JDK 17 or newer (Android Studio's bundled JDK works).
- The dev stack running, for anything that signs in: `docker compose -f docker/compose.dev.yml up`.

## Install

`apps/mobile` is not in the root pnpm workspace: it has its own install and lockfile
(`apps/mobile/pnpm-lock.yaml`). The packages it shares (`@vault/core`, `@vault/api-client`,
`@vault/vault-client`) are linked from `packages/`.

```sh
pnpm --dir apps/mobile install
```

The root `pnpm test` and `pnpm typecheck` already chain `pnpm --dir apps/mobile test` and
`pnpm --dir apps/mobile typecheck`, so they need this install first. `pnpm check:mobile-react` checks
that the app and the root tree resolve one copy of React.

## Run in development

```sh
# bash
APP_VARIANT=development pnpm --dir apps/mobile android
```

```powershell
# PowerShell
$env:APP_VARIANT='development'; pnpm --dir apps/mobile android
```

`APP_VARIANT=development` is required to use the dev stack: it turns on `extra.devHttp` in `app.config.ts`,
without which the app rejects `http://10.0.2.2:3000` ("Use an https:// address") on the sign-in screen.
Set it for every prebuild and run that should talk to the dev stack. EAS `development` builds set it themselves.

This runs `expo run:android`: it generates `apps/mobile/android` with `expo prebuild` (the folder is
generated, not committed), builds a debug development client, installs it on the running emulator or
the USB phone and starts Metro. Later runs only need `pnpm --dir apps/mobile exec expo start`.
`pnpm --dir apps/mobile prebuild` regenerates the native folder from scratch (`expo prebuild --clean`).

### Pointing it at the dev stack

On the sign-in screen open **Advanced**, set **Server address** and press **Save server**.

- Emulator: `http://10.0.2.2:3000`. `10.0.2.2` is the host as the emulator sees it.
- Phone on the same network: `http://<LAN IP of the PC>:3000`. The dev server only listens on
  `127.0.0.1`, so the phone needs a port forward or a tunnel to reach it.

Plain `http://` is allowed in `APP_VARIANT=development` builds for `10.0.2.2` and private-network addresses only. Release
builds accept HTTPS only.

### The self-test screen

A debug-only screen runs the shared `@vault/core` crypto vectors (Argon2, HKDF, AES-GCM, X25519 seal,
TOTP) on Hermes with the real native modules. Open it with the deep link
`adb shell am start -a android.intent.action.VIEW -d vault://self-test`, press **Run**, and expect
`0 failed` in the summary.

## Vaults and teams

Tap the title of the vault list to choose a vault. The list that opens has **New vault** and **New team**. A vault is an extra personal space just for you (a team with
one member, marked personal in your encrypted, synced space list); a team is shared with others you invite from the
web app. The settings button next to a vault in that list renames it or deletes it. Deleting asks for your
master password, which is checked on the phone, and, when two-factor sign-in is on, the code from your authenticator
app. It cannot be undone.

When the server shows the phone a team that your other devices have not vouched for, or one you left earlier, the
list shows "N teams need your OK on this device". Open it and press **I know this team** for each team you
recognise. Vaults and teams you already approved on another device, the web app or the extension are trusted
without asking, once that device has synced its space list on a current app version (an older version, or one that
has not synced since, has not shared its approvals yet).

## Tests

```sh
pnpm --dir apps/mobile test        # vitest (pure logic) then jest (components, session)
pnpm --dir apps/mobile typecheck
pnpm test                          # whole repo, includes the line above
```

### Maestro flows (end to end)

Two [Maestro](https://maestro.mobile.dev) flows are in `apps/mobile/maestro`:

- `self-test.yaml`: opens `vault://self-test`, taps Run, asserts `0 failed`. Needs no server.
- `sign-in-and-totp.yaml`: points the app at the dev stack, signs in, adds an item with the TOTP link
  `otpauth://totp/Test:e2e?secret=JBSWY3DPEHPK3PXP&issuer=Test`, checks the 6-digit code, copies it,
  locks, unlocks with the master password and checks the item is still there.

They run against a development build on the emulator, with the dev stack up. Build and install it first with
`APP_VARIANT=development` set (without it the app refuses the `http://` dev address):

```powershell
# PowerShell
$env:APP_VARIANT='development'; pnpm --dir apps/mobile android
```

```sh
# bash
APP_VARIANT=development pnpm --dir apps/mobile android
```

The flows need that build. The sign-in flow reads two variables, so no password is stored in the file:

- `EMAIL`: the account, `android-test@example.test` in the dev database.
- `MASTER_PASSWORD`: its master password, the `MASTER` constant in `e2e/tests/helpers.ts`.
- `SERVER` (optional): defaults to `http://10.0.2.2:3000`.

```sh
maestro test apps/mobile/maestro/self-test.yaml
maestro test -e EMAIL=android-test@example.test -e MASTER_PASSWORD='<master password>' apps/mobile/maestro/sign-in-and-totp.yaml
```

**Status: the flows are written but have not been run yet.** Maestro is not installed on the
development host, so running them is part of [the hand-off](#before-the-first-release). Expect to
adjust a selector or a wait the first time.

Known risk: the app sets `FLAG_SECURE` (no screenshots, hidden in the recents list). That does not
normally block Maestro, which drives the UI through the accessibility tree, but `takeScreenshot` and
screen recording will show black. If a setup does block it, a debug-only flag to turn `FLAG_SECURE` off
would be needed.

## Versions

`apps/mobile` uses the versions its Expo SDK fixes, not "latest of everything":

```sh
pnpm --dir apps/mobile exec expo install --check   # lists what drifted from the SDK
pnpm --dir apps/mobile exec expo install --fix     # moves it back
```

Move to each new Expo SDK as soon as it is out. The root `pnpm up:latest` does both halves:
`pnpm up -r --latest && pnpm --dir apps/mobile exec expo install --fix`. The rest of the repo stays on
latest.

## Windows: long paths break the native build

When the repo sits in a long path (with spaces, like `F:\Personal Projects\AI\...`), the CMake/ninja
build of the React Native modules passes Windows' 260 character path limit and fails. The opt-in
init script `apps/mobile/scripts/windows-short-cxx.gradle` moves every module's CMake tree to a short
root (default `C:/vcx`, change it with the `VAULT_CXX_DIR` environment variable) and tells CMake to
hash object paths that would pass 240 characters. Use it for a debug build from the command line, after
`pnpm --dir apps/mobile prebuild` with `APP_VARIANT=development` set (needed to use the dev stack), then Gradle with the script:

```powershell
# PowerShell
$env:APP_VARIANT='development'
$env:VAULT_CXX_DIR='C:/vcx'   # optional, this is the default
pnpm --dir apps/mobile prebuild
.\apps\mobile\android\gradlew.bat -p apps/mobile/android app:assembleDebug -x lint -x test -PreactNativeArchitectures=x86_64 -I "$PWD\apps\mobile\scripts\windows-short-cxx.gradle"
```

```sh
# bash
APP_VARIANT=development pnpm --dir apps/mobile prebuild
apps/mobile/android/gradlew -p apps/mobile/android app:assembleDebug -x lint -x test -PreactNativeArchitectures=x86_64 -I "$PWD/apps/mobile/scripts/windows-short-cxx.gradle"
```

Give `-I` a full path, as above: with `-p`, Gradle resolves a relative script path against
`apps/mobile/android`, not the repository root, and reports that the script does not exist.

Without `pnpm` installed, put `npx pnpm@9.15.0` in place of `pnpm` (the version in the root
`package.json`), or install it once with `npm install -g pnpm@9.15.0`.

Delete the build root folder after changing it. A short repo path (for example `C:\src\vault`) makes
the script unnecessary.

## Release

Releases are built with EAS Build, by hand (not from CI). The profiles are in `apps/mobile/eas.json`.
The upload key is managed by EAS and Play App Signing holds the app signing key.

```sh
cd apps/mobile
pnpm dlx eas-cli build -p android --profile preview      # APK, to install by hand
pnpm dlx eas-cli build -p android --profile production   # AAB, for Google Play
```

- **Install the APK by hand:** download it from the EAS build page, copy it to the phone (or
  `adb install vault.apk`) and allow installs from that source.
- **Play internal testing:** upload the production `.aab` in Play Console under *Testing, Internal
  testing, Create new release*, add testers, roll it out. `eas.json` has `autoIncrement` for the version
  code.

### A release build on your own machine

`gradlew assembleRelease` also writes `apps/mobile/releases/vault-<version>.apk`. It needs a private key: Expo's
template signs with a debug key that is public, so anyone could make an "update" that Android installs over the app
and that then reads its data. The build stops when it would use that key. Once, outside the repository:

```sh
keytool -genkeypair -v -keystore vault-release.jks -alias vault -keyalg RSA -keysize 4096 -validity 10000
```

Then in the `.gradle/gradle.properties` of your **home folder** (never the one in the project):

```properties
vaultReleaseStoreFile=C:/path/outside/the/repo/vault-release.jks
vaultReleaseStorePassword=...
vaultReleaseKeyAlias=vault
vaultReleaseKeyPassword=...
```

The version code comes from the version in `app.config.ts` (0.1.36 is 1036), so raising the version is enough and Android
refuses an older build over a newer one. The APKs up to 0.1.36 in `releases/` have code 1. EAS keeps its own count (`eas.json`).

Add `-PreactNativeArchitectures=arm64-v8a` to build for 64-bit phones only (about 50 MB). With all four processor
types the APK is over 150 MB, more than the 100 MB GitHub accepts for a file.

Back the keystore and its password up: without them no update installs over the app. An APK from EAS has another key,
so pick one of the two for the phones you hand the app to.

**0.1.25 and 0.1.26 were signed with the debug key.** Do not hand them out. Whoever runs one must sync, uninstall it,
and install a properly signed build: Android refuses an update with another key.

### Check the permissions of every release build

Libraries merge their own permissions into the manifest, so `app.config.ts` alone does not show what a
release asks for (spec §9). Check the built file before every upload. The list must be exactly:

- `android.permission.CAMERA`, `android.permission.INTERNET`, `android.permission.USE_BIOMETRIC`;
- `android.permission.USE_FINGERPRINT` (from `androidx.biometric`, needed on API 24-27);
- `android.permission.ACCESS_NETWORK_STATE` (from `androidx.media3` and Google's `datatransport` libraries: only
  shows whether the phone is online, and Android grants it without asking);
- `nl.gekophetweb.vault.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION` (from `androidx.core`: a signature
  permission of the app itself, which no user sees).

Anything else (for example `READ_MEDIA_IMAGES`, `DETECT_SCREEN_CAPTURE` or a storage permission) blocks
the release: add it to `blockedPermissions` in `app.config.ts`, after checking that the library still
works without it.

On the EAS artifacts, with the Android SDK's `cmdline-tools` and `bundletool`:

```sh
apkanalyzer manifest permissions vault.apk                                            # preview APK
bundletool dump manifest --bundle vault.aab --xpath /manifest/uses-permission/@android:name   # production AAB
```

Or locally, without a full build (the manifest merge only, no native compile):

```sh
pnpm --dir apps/mobile prebuild
apps/mobile/android/gradlew -p apps/mobile/android app:processReleaseManifest
grep -o 'uses-permission[^>]*android:name="[^"]*"' apps/mobile/android/app/build/intermediates/merged_manifests/release/processReleaseManifest/AndroidManifest.xml
```

```powershell
# PowerShell
pnpm --dir apps/mobile prebuild
.\apps\mobile\android\gradlew.bat -p apps/mobile/android app:processReleaseManifest
Select-String -Path apps/mobile/android/app/build/intermediates/merged_manifests/release/processReleaseManifest/AndroidManifest.xml -Pattern 'uses-permission' -Context 0,1
```

The library each entry came from is in
`apps/mobile/android/app/build/outputs/logs/manifest-merger-release-report.txt`.

## Before the first release

These need accounts that are yours, so they are not done in the repository. Everything else is ready.

1. **Expo account and EAS project, and the upload key.**
2. **Play Console app**, with Play App Signing, the "Set up your app" declarations and the store listing.

   Both are explained step by step in
   [android-install-and-registration.md](android-install-and-registration.md), which also covers putting
   the app on a phone (APK by hand or Play internal testing).
3. **Maestro.** Install Maestro (see maestro.mobile.dev), start the emulator and the dev stack, install
   the debug build, then run both flows with the commands in [Maestro flows](#maestro-flows-end-to-end).
   Fix any selector that needs it and commit the result.
