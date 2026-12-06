package nl.gekophetweb.vault.keystore

import android.content.Context
import android.content.SharedPreferences
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_STRONG
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * The account key behind strong biometrics (spec §7.3). Each user's value is encrypted with its
 * own AES-256-GCM key in the Android Keystore that
 * - needs user authentication for every single use (setUserAuthenticationRequired, no validity
 *   duration), by a strong (class 3) biometric only: never the device PIN, pattern or password;
 * - is invalidated when a biometric is enrolled or all are removed (setInvalidatedByBiometricEnrollment).
 * The prompt is a BiometricPrompt with a CryptoObject, limited to BIOMETRIC_STRONG. The IV and the
 * ciphertext live in this module's own SharedPreferences (the app has allowBackup=false).
 *
 * Keys cross to JS as base64url. `read` never rejects: it resolves `{ ok: true, key }` or
 * `{ ok: false, reason }` with reason invalidated, cancelled, lockout, unavailable or missing.
 */
class VaultKeystoreModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("VaultKeystore")

    Function("available") {
      strongBiometricStatus() == BiometricManager.BIOMETRIC_SUCCESS
    }

    // BiometricPrompt must be created and shown on the main thread.
    AsyncFunction("set") { userId: String, keyB64: String, title: String, negative: String, promise: Promise ->
      set(alias(userId), keyB64, title, negative, promise)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("read") { userId: String, title: String, negative: String, promise: Promise ->
      read(alias(userId), title, negative, promise)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("delete") { userId: String ->
      delete(alias(userId))
    }
  }

  private fun set(alias: String, keyB64: String, title: String, negative: String, promise: Promise) {
    val plain = unb64(keyB64)
    try {
      if (strongBiometricStatus() != BiometricManager.BIOMETRIC_SUCCESS) {
        plain.fill(0)
        return promise.reject("ERR_BIOMETRIC_UNAVAILABLE", "No strong biometric is set up on this phone", null)
      }
      val activity = activity() ?: run {
        plain.fill(0)
        return promise.reject("ERR_BIOMETRIC_UNAVAILABLE", "The app is not in the foreground", null)
      }
      delete(alias)
      val cipher = Cipher.getInstance(TRANSFORMATION)
      cipher.init(Cipher.ENCRYPT_MODE, createKey(alias))
      prompt(activity, title, negative, cipher, onSuccess = { c ->
        try {
          val ct = c.doFinal(plain)
          if (!prefs().edit().putString(alias, b64(c.iv) + "." + b64(ct)).commit()) {
            throw IllegalStateException("Could not save the biometric key")
          }
          promise.resolve(null)
        } catch (e: Exception) {
          delete(alias)
          promise.reject("ERR_BIOMETRIC_KEY", e.message, e)
        } finally {
          plain.fill(0)
        }
      }, onError = { reason ->
        plain.fill(0)
        delete(alias)
        promise.reject("ERR_BIOMETRIC_" + reason.uppercase(), "Biometric prompt ended: $reason", null)
      })
    } catch (e: Exception) {
      plain.fill(0)
      delete(alias)
      promise.reject("ERR_BIOMETRIC_KEY", e.message, e)
    }
  }

  private fun read(alias: String, title: String, negative: String, promise: Promise) {
    val stored = prefs().getString(alias, null)?.split(".")
    val key = try {
      keyStore().getKey(alias, null) as? SecretKey
    } catch (e: Exception) {
      null
    }
    if (stored == null || stored.size != 2 || key == null) {
      delete(alias)
      return promise.resolve(failure("missing"))
    }
    val ct = unb64(stored[1])
    val cipher = Cipher.getInstance(TRANSFORMATION)
    try {
      cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, unb64(stored[0])))
    } catch (e: KeyPermanentlyInvalidatedException) {
      // Biometrics changed (one added, or all removed): this key can never be used again.
      delete(alias)
      return promise.resolve(failure("invalidated"))
    } catch (e: Exception) {
      return promise.resolve(failure("unavailable"))
    }
    if (strongBiometricStatus() != BiometricManager.BIOMETRIC_SUCCESS) {
      return promise.resolve(failure("unavailable"))
    }
    val activity = activity() ?: return promise.resolve(failure("unavailable"))
    prompt(activity, title, negative, cipher, onSuccess = { c ->
      var plain: ByteArray? = null
      try {
        plain = c.doFinal(ct)
        promise.resolve(mapOf("ok" to true, "key" to b64(plain)))
      } catch (e: Exception) {
        // The stored value no longer opens: it is of no use any more.
        delete(alias)
        promise.resolve(failure("missing"))
      } finally {
        plain?.fill(0)
      }
    }, onError = { reason -> promise.resolve(failure(reason)) })
  }

  private fun prompt(
    activity: FragmentActivity,
    title: String,
    negative: String,
    cipher: Cipher,
    onSuccess: (Cipher) -> Unit,
    onError: (String) -> Unit
  ) {
    val info = BiometricPrompt.PromptInfo.Builder()
      .setTitle(title)
      .setNegativeButtonText(negative)
      // Strong (class 3) biometrics only; no DEVICE_CREDENTIAL (spec §7.3).
      .setAllowedAuthenticators(BIOMETRIC_STRONG)
      .setConfirmationRequired(false)
      .build()
    val callback = object : BiometricPrompt.AuthenticationCallback() {
      override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
        val c = result.cryptoObject?.cipher
        if (c == null) onError("unavailable") else onSuccess(c)
      }

      override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
        onError(reasonOf(errorCode))
      }
      // onAuthenticationFailed (a finger not recognised): the prompt stays open and counts toward lockout.
    }
    BiometricPrompt(activity, ContextCompat.getMainExecutor(activity), callback)
      .authenticate(info, BiometricPrompt.CryptoObject(cipher))
  }

  private fun reasonOf(code: Int): String = when (code) {
    BiometricPrompt.ERROR_LOCKOUT, BiometricPrompt.ERROR_LOCKOUT_PERMANENT -> "lockout"
    BiometricPrompt.ERROR_USER_CANCELED,
    BiometricPrompt.ERROR_NEGATIVE_BUTTON,
    BiometricPrompt.ERROR_CANCELED,
    BiometricPrompt.ERROR_TIMEOUT -> "cancelled"
    else -> "unavailable"
  }

  private fun createKey(alias: String): SecretKey {
    val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
      .setKeySize(256)
      .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
      .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
      .setUserAuthenticationRequired(true)
      .setInvalidatedByBiometricEnrollment(true)
      .apply {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
          // Timeout 0: every use needs its own authentication, and only a strong biometric counts.
          setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG)
        }
        // Before Android 11, a key without a validity duration needs a biometric for every use (the default).
      }
      .build()
    return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE).run {
      init(spec)
      generateKey()
    }
  }

  private fun delete(alias: String) {
    try {
      keyStore().deleteEntry(alias)
    } finally {
      prefs().edit().remove(alias).commit()
    }
  }

  private fun strongBiometricStatus(): Int = BiometricManager.from(context).canAuthenticate(BIOMETRIC_STRONG)

  private fun activity(): FragmentActivity? = appContext.currentActivity as? FragmentActivity

  private fun keyStore(): KeyStore = KeyStore.getInstance(KEYSTORE).apply { load(null) }

  private fun prefs(): SharedPreferences = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

  private fun failure(reason: String) = mapOf("ok" to false, "reason" to reason)

  private fun alias(userId: String) = "vault.bio.$userId"

  private fun b64(bytes: ByteArray): String = Base64.encodeToString(bytes, B64_FLAGS)

  private fun unb64(s: String): ByteArray = Base64.decode(s, B64_FLAGS)

  companion object {
    private const val KEYSTORE = "AndroidKeyStore"
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private const val GCM_TAG_BITS = 128
    private const val PREFS = "vault_keystore"
    private const val B64_FLAGS = Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING
  }
}
