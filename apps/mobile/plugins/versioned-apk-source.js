const MARKER = "// with-versioned-apk";

// 1. Signing: Expo's template signs release builds with debug.keystore, a key everyone has (it ships in the public
//    expo package): anyone could sign an "update" Android installs over the app, with its data. A local release build
//    uses the private keystore named in the user's own Gradle properties (docs/android-app.md, "Release"); EAS sets
//    its own signing config. Whatever is left on the debug key, or unsigned, is refused before anything is built.
// 2. After assembleRelease, copy the APK to apps/mobile/releases/vault-<versionName>.apk. That folder is tracked in
//    git, like the extension's release zips.
const SNIPPET = `
${MARKER}
if (findProperty("vaultReleaseStoreFile")) {
    android {
        signingConfigs {
            vaultRelease {
                storeFile file(findProperty("vaultReleaseStoreFile"))
                storePassword findProperty("vaultReleaseStorePassword")
                keyAlias findProperty("vaultReleaseKeyAlias")
                keyPassword findProperty("vaultReleaseKeyPassword")
            }
        }
        buildTypes {
            release {
                signingConfig signingConfigs.vaultRelease
            }
        }
    }
}
gradle.taskGraph.whenReady { graph ->
    def releasing = graph.allTasks.any { it.project == project && it.name in ["packageRelease", "bundleRelease", "signReleaseBundle"] }
    def store = android.buildTypes.release.signingConfig?.storeFile
    if (releasing && (store == null || store.name == "debug.keystore")) {
        throw new GradleException("This release build would be signed with the public debug key (or not at all). Set vaultReleaseStoreFile and the other vaultRelease properties in your own .gradle/gradle.properties, or build with EAS: see docs/android-app.md, Release.")
    }
}
tasks.matching { it.name == "assembleRelease" }.configureEach { t ->
    t.doLast {
        def name = "vault-\${android.defaultConfig.versionName}.apk"
        copy {
            from(layout.buildDirectory.file("outputs/apk/release/app-release.apk"))
            into(new File(rootDir, "../releases"))
            rename { name }
        }
        logger.lifecycle("Release APK: releases/\${name}")
    }
}
`;

/** app/build.gradle with the release signing check and the versioned APK copy (unchanged when it already has them). */
const addVersionedApk = (source) => (source.includes(MARKER) ? source : source + SNIPPET);

module.exports = { addVersionedApk };
