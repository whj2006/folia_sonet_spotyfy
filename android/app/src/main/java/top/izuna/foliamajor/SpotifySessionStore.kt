package top.izuna.foliamajor

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.util.AtomicFile

import org.json.JSONException
import org.json.JSONObject

import java.io.File
import java.io.FileNotFoundException
import java.security.KeyStore
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Spotify refresh credentials stay in this app and are excluded from Android backups. */
internal object SpotifySessionStore {
    private const val KEY_ALIAS = "folia_spotify_session"
    private const val IV_BYTES = 12
    private const val TAG_BITS = 128
    private const val CIPHER = "AES/GCM/NoPadding"
    private const val FORMAT_VERSION = 1

    private fun file(context: Context) = AtomicFile(File(context.noBackupFilesDir, "folia_spotify_session.bin"))

    private fun keyStore() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    private fun savedKey() = keyStore().getKey(KEY_ALIAS, null) as? SecretKey

    private fun newKey(): SecretKey {
        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        ).setKeySize(256)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .build()
        return KeyGenerator.getInstance("AES", "AndroidKeyStore").apply { init(spec) }.generateKey()
    }

    private fun discard(context: Context): Nothing? {
        clear(context)
        return null
    }

    @Synchronized
    fun read(context: Context): JSONObject? {
        val sealed = try {
            file(context).readFully()
        } catch (_: FileNotFoundException) {
            return null
        }
        if (sealed.size <= 1 + IV_BYTES + TAG_BITS / 8 || sealed[0].toInt() != FORMAT_VERSION) return discard(context)
        return try {
            val key = savedKey() ?: return discard(context)
            val cipher = Cipher.getInstance(CIPHER)
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, sealed, 1, IV_BYTES))
            val start = 1 + IV_BYTES
            JSONObject(String(cipher.doFinal(sealed, start, sealed.size - start), Charsets.UTF_8))
        } catch (_: AEADBadTagException) {
            discard(context)
        } catch (_: KeyPermanentlyInvalidatedException) {
            discard(context)
        } catch (_: JSONException) {
            discard(context)
        }
    }

    @Synchronized
    fun write(context: Context, clientId: String, refreshToken: String) {
        val plain = JSONObject().put("clientId", clientId).put("refreshToken", refreshToken)
        val cipher = Cipher.getInstance(CIPHER)
        cipher.init(Cipher.ENCRYPT_MODE, savedKey() ?: newKey())
        val iv = cipher.iv
        check(iv.size == IV_BYTES)
        val sealed = byteArrayOf(FORMAT_VERSION.toByte()) + iv + cipher.doFinal(plain.toString().toByteArray(Charsets.UTF_8))
        val target = file(context)
        val output = target.startWrite()
        try {
            output.write(sealed)
            output.fd.sync()
        } catch (error: Exception) {
            target.failWrite(output)
            throw error
        }
        target.finishWrite(output)
        // AtomicFile logs a failed rename without throwing. Confirm the new token was published.
        check(target.readFully().contentEquals(sealed)) { "Spotify session write could not be confirmed" }
    }

    @Synchronized
    fun clear(context: Context) {
        val target = file(context)
        target.delete()
        // Invalidate the ciphertext even if Android could not remove the base file or its backup.
        keyStore().deleteEntry(KEY_ALIAS)
    }
}
