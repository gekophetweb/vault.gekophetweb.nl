# Android app: registration and installing

This guide covers the one-time account and store setup for the Android app, and how to put the app
on a phone. Building and developing the app is in [android-app.md](android-app.md).

Store fees and Google Play rules change from time to time. Where this guide names one, check the
linked page before you rely on it.

## What you need

| What | Why | Cost |
|---|---|---|
| An [Expo](https://expo.dev) account | EAS Build makes the release builds and keeps the upload key | Free plan has a monthly build limit, see [expo.dev/pricing](https://expo.dev/pricing) |
| A [Google Play developer account](https://play.google.com/console/signup) | Publishing, including internal testing | One-time registration fee and identity check |
| A privacy policy page on a public URL | Google Play asks for one for every app | You write and host it: the web app has no privacy page yet |
| A review account on the production server | Play's reviewers must be able to sign in | Free: register one through the web app |

On the computer: Node and pnpm (see [android-app.md](android-app.md#prerequisites-on-the-host)) and
the install of `apps/mobile` (`pnpm --dir apps/mobile install`). EAS commands run through `pnpm dlx`,
so nothing else needs installing.

## Part 1: Registration (once)

### 1. Expo account and EAS project

1. Create an account at [expo.dev](https://expo.dev/signup).
2. From `apps/mobile`, sign in and create the project:

   ```sh
   cd apps/mobile
   pnpm dlx eas-cli login
   pnpm dlx eas-cli init
   ```

3. `app.config.ts` is a dynamic config (TypeScript), so `eas init` cannot write the project id into it
   itself. It prints the id and asks you to add it. Add it next to the existing `devHttp` in `extra`,
   and keep `devHttp`:

   ```ts
   extra: {
     devHttp: isDevelopment,
     eas: { projectId: "<the id eas init printed>" },
   },
   ```

   If the project belongs to an Expo organization rather than your own account, also add
   `owner: "<organization>"` at the top level of the config.
4. Run `pnpm dlx eas-cli init` again. It should now find the project and change nothing.
5. Commit the change. The project id is not a secret.

### 2. The upload key

The first production build asks how to sign the app:

```sh
pnpm dlx eas-cli build -p android --profile production
```

- Let EAS generate a new keystore. This is the **upload key**: it signs what you send to Google Play.
- EAS stores it. Download a backup and keep it somewhere safe, outside the repository:
  `pnpm dlx eas-cli credentials` → Android → production → *Download credentials*.
- If EAS asks to set up the remote version code (`eas.json` has `appVersionSource: remote` and
  `autoIncrement`), accept. EAS then raises the version code on every production build.

Google Play keeps the real **app signing key** (Play App Signing, below). If the upload key is ever
lost, Google can reset it. The app signing key cannot be replaced.

### 3. Google Play developer account

1. Sign up at [play.google.com/console/signup](https://play.google.com/console/signup). Pick a
   personal or an organization account, pay the registration fee and complete the identity check.
   Verification can take a few days.
2. Know the testing rule for new **personal** accounts: before the app may go to production,
   Google requires a closed test with a minimum number of testers over a minimum number of days
   (at the time of writing 12 testers for 14 days, see
   [Google's help page](https://support.google.com/googleplay/android-developer/answer/14151465)).
   Internal testing has no such rule and is available as soon as the app exists.

### 4. Create the app in Play Console

1. **Home → Create app.**
   - App name: `Vault`.
   - Default language: your choice.
   - App or game: **App**.
   - Free or paid: **Free**. Once published as free, it cannot become paid.
   - Accept the declarations.
2. Upload the first `.aab` by hand (see [Part 2](#install-through-google-play-internal-testing)).
   That upload fixes the application id to `nl.gekophetweb.vault` for good, and turns on
   **Play App Signing**, the default for new apps. Accept it.

### 5. Finish "Set up your app"

Play Console's dashboard lists the declarations every app needs. The ones that need thought for this
app are below. Answer the rest honestly: no ads, not a news app, not a government app, no financial
or health features.

- **Privacy policy:** the URL of your privacy page. It should say:
  - what the server stores: the account email and the encrypted vault;
  - that the vault is encrypted on the device with a key the server never sees;
  - that the camera is used only to scan 2FA QR codes, and nothing leaves the phone;
  - how to delete the account.
- **App access:** choose *All or some functionality is restricted* and give the reviewers the review
  account:
  - the email and master password;
  - that the server is the default `https://vault.gekophetweb.nl`;
  - which region to choose, if the sign-in screen shows the region list.

  Use an account that holds only test items. Change its master password if you ever reuse it.
- **Data safety:**
  - **Collected:** the email address, for account management.
  - **Vault contents:** stored on the server, but end-to-end encrypted. Read Google's current
    guidance on end-to-end encrypted data before deciding how to declare it.
  - **Encryption in transit:** yes, the app uses HTTPS only.
  - **Deletion:** users can delete their account in the web app (Settings → Delete account). Give that
    page as the deletion URL: `https://vault.gekophetweb.nl/vault/settings`.
  - **Not collected:** no location, no contacts, no photos (the picture picker reads one image on the
    device and sends nothing), no analytics, no crash reporting.
- **Content rating:** fill in the questionnaire. A password manager with no user-to-user content
  normally gets the lowest rating.
- **Target audience:** adults (18+) is the simple choice. Including children brings extra rules.

The app asks only for `INTERNET`, `ACCESS_NETWORK_STATE`, `CAMERA` and `USE_BIOMETRIC`, plus
`USE_FINGERPRINT` on old Android versions. It needs no photo, storage or location declaration. Check this on every release build:
[permissions check](android-app.md#check-the-permissions-of-every-release-build).

### 6. Store listing

**Grow → Store presence → Main store listing:**

- **Short description:** up to 80 characters, for example "Zero-knowledge password manager with
  free 2FA codes".
- **Full description:** up to 4000 characters.
- **App icon:** 512 × 512 PNG. The adaptive icon in `apps/mobile/assets/images` is the source.
- **Feature graphic:** 1024 × 500.
- **Phone screenshots:** at least two.

**Screenshots need a plan.** The app blocks screenshots (`FLAG_SECURE`), so `adb screencap` and the
phone's own screenshot give a black image. Use one of these:
- mock-ups made from the design;
- a local, never-uploaded debug build with the `./plugins/with-flag-secure` line taken out of
  `app.config.ts`.

Never ship a build without it.

### 7. Optional: uploads from the command line

After the first manual upload, `eas submit` can upload new builds for you.

1. In Google Cloud, create a service account.
2. In Play Console → **Users and permissions**, invite it with release rights for this app.
3. Download its JSON key. **It is a secret:** keep it out of the repository.
4. Give it to EAS: run `pnpm dlx eas-cli credentials` and add it as the Google service account key.
   Or point `submit.production.android.serviceAccountKeyPath` in `eas.json` at a path outside the
   repository.
5. Then: `pnpm dlx eas-cli submit -p android --profile production`.

## Part 2: Installing the app

Three ways onto a phone, from quickest to most official. Before every release build, run the
[permissions check](android-app.md#check-the-permissions-of-every-release-build).

### Install an APK by hand (preview build)

Use this for your own phone, before the app is in Play.

1. Build it:

   ```sh
   cd apps/mobile
   pnpm dlx eas-cli build -p android --profile preview
   ```

2. When the build finishes, open its page on expo.dev. Scan the QR code with the phone, or download
   the `.apk`.
3. On the phone, open the file. Android asks to allow installs from that app (the browser or Files):
   allow it, then **Install**. Google Play Protect may warn about an unknown app: choose
   **Install anyway**.
4. Or, with the phone connected over USB with USB debugging on: `adb install vault.apk`.

**Update:** install a newer preview APK over it. Your vault stays.

### Install through Google Play internal testing

Use this for yourself and up to 100 testers, through the Play Store.

1. Build the bundle: `pnpm dlx eas-cli build -p android --profile production`.
2. Download the `.aab` from the build page.
3. In Play Console: **Test and release → Testing → Internal testing → Create new release**. Upload
   the `.aab`, add release notes and roll it out.
4. Under **Testers**, make an email list with each tester's Google account.
5. Send the testers the opt-in link from the same page. Each one opens it, accepts, and installs Vault
   from the Play Store.

Internal releases usually show up within minutes.

**Update:** each new production build gets a higher version code by itself. Upload it as a new
internal release. Testers get it as a normal Play update.

**Switching from a hand-installed APK to the Play version:** uninstall the APK first. Play signs
the app with a different key, so Android will not install one over the other. Uninstalling deletes
the phone's local copy of the vault. Open the app once beforehand and let it sync, so nothing is lost.

### Install a development build

Use this for working on the app itself: an emulator or USB phone with Metro. See
[android-app.md](android-app.md#run-in-development).

## First start on the phone

1. Open **Vault** and sign in with your vault account.
   - The app uses `https://vault.gekophetweb.nl` unless you change it under **Advanced**.
   - If the server offers more than one region, pick yours from the list.
2. After the first sign-in the app offers fingerprint unlock. It is optional. You can turn it on or
   off later in **Settings**.
3. Set **Auto-lock** in **Settings**. The default is 5 minutes.

## Removing it

Uninstall Vault the usual way. This deletes the phone's local copy of your vault and the fingerprint
key. Your account and vault on the server stay. Changes not synced yet are lost, so open the app once
first and let it sync.
