import { Inject, Injectable } from '@nestjs/common';
import { IdentityType } from '@prisma/client';
import { parsePhoneNumberWithError } from 'libphonenumber-js';

import { PlatformId, PublicValue } from '@common/interfaces';
import { serializeError } from '@common/utils/error.utils';
import { normalizeIdentityValue } from '@common/utils/identity.utils';
import { BaseService } from '@core/base';
import { CRYPTO_AAD } from '@core/crypto/crypto.constants';
import {
  CryptoUtils,
  decryptAesGcm,
  encryptAesGcm,
  generateDataKey,
} from '@core/crypto/crypto.utils';
import type { IKeyManager } from '@core/kms/key-manager.interface';
import { LoggerService } from '@core/logger';

export interface EncryptedValue {
  ciphertext: Uint8Array;
  iv: Uint8Array;
  tag: Uint8Array;
  wrappedKey: Uint8Array;
  keyId: string;
}

export interface ParsedEncryptedText {
  keyId: string;
  ivBase64: string;
  tagBase64: string;
  wrappedKeyBase64: string;
  ciphertextBase64: string;
}

/**
 * Orchestrates cryptographic operations for sensitive user identity data (PII).
 *
 * Handles envelope encryption by coordinating AES-GCM data encryption with the KMS key manager,
 * generating blinded hashes for exact-match querying, and creating safe, masked representations
 * for logging or UI display.
 */
@Injectable()
export class IdentityCryptoService extends BaseService {
  constructor(
    logger: LoggerService,
    @Inject('KEY_MANAGER') private readonly keyManager: IKeyManager,
  ) {
    super(logger);
  }

  /**
   * Encrypts, hashes, and masks a public identity value (like an email or phone number).
   *
   * Normalizes the input before processing to ensure deterministic hashes. The resulting payload
   * contains everything needed to store the encrypted value securely and query it via the blinded hash.
   *
   * @param value - The raw identity value to process (e.g., "john.doe@example.com").
   * @param type - The type of identity, used to determine normalization and masking rules.
   * @returns An object containing the ciphertext, IV, authentication tag, wrapped data key, KMS key ID, deterministic hash, and a masked string.
   */
  public async processPublicValue(
    value: string,
    type: IdentityType,
  ): Promise<PublicValue> {
    const normalized = normalizeIdentityValue(value, type);
    const hash = await this.computeHash(normalized);
    const encryptedPublicValue = await this.encryptPublicValue(normalized);

    // For PHONE identities, mask from the original value so that `maskPhone` can
    // receive the `+CC...` prefix and feed it to libphonenumber-js for an authoritative
    // country-code split. For all other identity types the normalized form is used
    // (email masking, for example, relies on the lowercase trimmed string).
    const valueForMask = type === IdentityType.PHONE ? value : normalized;
    const masked = this.maskPublicValue(valueForMask, type);

    return {
      publicValueHash: hash,
      publicValueCiphertext: encryptedPublicValue.ciphertext,
      publicValueIv: encryptedPublicValue.iv,
      publicValueTag: encryptedPublicValue.tag,
      publicValueWrappedKey: encryptedPublicValue.wrappedKey,
      publicValueKeyId: encryptedPublicValue.keyId,
      publicValueMasked: masked,
    };
  }

  /**
   * Encrypts and hashes a platform identifier (like an Apple or Google OAuth ID).
   *
   * Normalizes the ID to lowercase and trims whitespace to ensure consistent hashing for lookups.
   *
   * @param platformId - The raw third-party platform identifier.
   * @returns An object containing the ciphertext, IV, authentication tag, wrapped data key, KMS key ID, and deterministic hash.
   */
  public async processPlatformId(platformId: string): Promise<PlatformId> {
    const normalizedPlatformId = platformId.trim().toLowerCase();
    const hash = await this.computeHash(normalizedPlatformId);
    const encryptedPlatformId =
      await this.encryptPlatformId(normalizedPlatformId);

    return {
      platformIdHash: hash,
      platformIdCiphertext: encryptedPlatformId.ciphertext,
      platformIdIv: encryptedPlatformId.iv,
      platformIdTag: encryptedPlatformId.tag,
      platformIdWrappedKey: encryptedPlatformId.wrappedKey,
      platformIdKeyId: encryptedPlatformId.keyId,
    };
  }

  /**
   * Encrypts a plaintext string using AES-GCM envelope encryption.
   *
   * Generates a unique ephemeral data key, encrypts the data, and then wraps the data key
   * using the injected KMS provider.
   *
   * @param value - The plaintext string to encrypt.
   * @returns The ciphertext and GCM parameters alongside the KMS-wrapped data key as Buffers.
   */
  async encryptPublicValue(
    value: string,
    aad: string = CRYPTO_AAD.IDENTITY_PUBLIC_VALUE,
  ): Promise<EncryptedValue> {
    const dataKey = generateDataKey();
    const { wrappedKey, keyId } = await this.keyManager.wrapDataKey(dataKey);
    const { ciphertext, iv, tag } = encryptAesGcm(value, dataKey, aad);

    return {
      ciphertext,
      iv,
      tag,
      wrappedKey,
      keyId,
    };
  }

  /**
   * Encrypts a platform ID using AES-GCM envelope encryption.
   *
   * Functions identically to `encryptPublicValue`, generating a fresh data key
   * and wrapping it via KMS.
   *
   * @param platformId - The plaintext platform ID to encrypt.
   * @param aad - Domain-separation AAD string (defaults to `Identity.platformId`).
   * @returns The ciphertext and GCM parameters alongside the KMS-wrapped data key as Buffers.
   */
  async encryptPlatformId(
    platformId: string,
    aad: string = CRYPTO_AAD.IDENTITY_PLATFORM_ID,
  ): Promise<EncryptedValue> {
    const dataKey = generateDataKey();
    const { wrappedKey, keyId } = await this.keyManager.wrapDataKey(dataKey);
    const { ciphertext, iv, tag } = encryptAesGcm(platformId, dataKey, aad);

    return {
      ciphertext,
      iv,
      tag,
      wrappedKey,
      keyId,
    };
  }

  private async decryptValue(
    ciphertext: Uint8Array,
    iv: Uint8Array,
    tag: Uint8Array,
    wrappedKey: Uint8Array,
    keyId: string,
    aad: string,
  ): Promise<string> {
    const wrapped = Buffer.from(wrappedKey);
    const dataKey = await this.keyManager.unwrapDataKey(wrapped, keyId);
    return decryptAesGcm(
      Buffer.from(ciphertext),
      Buffer.from(iv),
      Buffer.from(tag),
      dataKey,
      aad,
    );
  }

  /**
   * Decrypts an encrypted public identity value back to its original plaintext.
   *
   * Unwraps the encrypted data key via KMS and uses it to decrypt the AES-GCM ciphertext.
   *
   * @param data - The encrypted payload excluding hash and masked values.
   * @param aad - Domain-separation AAD string (defaults to `Identity.publicValue`).
   * @returns The original normalized plaintext identity value.
   * @throws {Error} When decryption fails (e.g., tampered ciphertext, invalid tag, or KMS unwrapping error).
   */
  async decryptPublicValue(
    data: Omit<PublicValue, 'publicValueHash' | 'publicValueMasked'>,
    aad: string = CRYPTO_AAD.IDENTITY_PUBLIC_VALUE,
  ): Promise<string> {
    return this.decryptValue(
      data.publicValueCiphertext,
      data.publicValueIv,
      data.publicValueTag,
      data.publicValueWrappedKey,
      data.publicValueKeyId,
      aad,
    );
  }

  /**
   * Decrypts an encrypted platform ID back to its original plaintext.
   *
   * Uses the KMS provider to unwrap the data key before performing AES-GCM decryption.
   *
   * @param data - The encrypted platform ID payload excluding the hash.
   * @param aad - Domain-separation AAD string (defaults to `Identity.platformId`).
   * @returns The original normalized plaintext platform ID.
   * @throws {Error} When decryption fails (e.g., tampered ciphertext, invalid tag, or KMS unwrapping error).
   */
  async decryptPlatformId(
    data: Omit<PlatformId, 'platformIdHash'>,
    aad: string = CRYPTO_AAD.IDENTITY_PLATFORM_ID,
  ): Promise<string> {
    return this.decryptValue(
      data.platformIdCiphertext,
      data.platformIdIv,
      data.platformIdTag,
      data.platformIdWrappedKey,
      data.platformIdKeyId,
      aad,
    );
  }

  /**
   * Computes a deterministic, blinded hash of the input string for secure lookups.
   *
   * Delegates the hashing mechanism to the KMS provider, which typically uses HMAC with a secret key
   * to prevent offline rainbow table attacks on the hashes.
   *
   * @param input - The normalized plaintext string to hash.
   * @returns The resulting 32-byte HMAC Uint8Array.
   */
  async computeHash(input: string): Promise<Uint8Array> {
    return this.keyManager.computeHash(input);
  }

  /**
   * Generates a safe, partially obfuscated version of an identity value for display or logging.
   *
   * Applies type-specific formatting (e.g., hiding most characters of an email or phone number)
   * while leaving enough information for user recognition or support debugging.
   *
   * @param value - The raw identity value to mask.
   * @param type - The type of identity, dictating which masking algorithm to apply.
   * @returns A partially redacted string (e.g., "j••••e@example.com").
   */
  maskPublicValue(value: string, type: IdentityType): string {
    if (type === IdentityType.PHONE) {
      return this.maskPhone(value);
    }
    if (type === IdentityType.EMAIL) {
      return this.maskEmail(value);
    }
    return value.charAt(0) + '••••' + value.slice(-2);
  }

  private maskPhone(phone: string): string {
    const trimmed = phone.trim();

    // When the value starts with `+`, use libphonenumber-js to unambiguously determine
    // the country calling code (1–3 digits). This correctly handles +1 (US/CA), +91
    // (IN), +852 (HK), etc., without any digit-counting heuristics.
    if (trimmed.startsWith('+')) {
      try {
        const parsed = parsePhoneNumberWithError(trimmed);
        const cc = parsed.countryCallingCode; // e.g. "91", "1", "852"
        const digits = trimmed.replace(/\D/g, '');
        return `+${cc}••••${digits.slice(-4)}`;
      } catch {
        // Fall through to the legacy path if libphonenumber rejects the number
        // (e.g. it's not yet a complete number).
      }
    }

    // Fallback for digits-only input (legacy values stored without the `+` prefix).
    const cleaned = trimmed.replace(/\D/g, '');
    if (cleaned.length <= 6) return '••••';
    return `+${cleaned.slice(0, 2)}••••${cleaned.slice(-4)}`;
  }

  private maskEmail(email: string): string {
    const [name, domain] = email.split('@');
    if (!domain) return '••••';
    const maskedName = name.charAt(0) + '••••' + name.charAt(name.length - 1);
    return `${maskedName}@${domain}`;
  }

  /**
   * Encrypts a plaintext string using AES-256-GCM envelope encryption and serializes
   * the result into a compact string format:
   * `enc:v1:<keyId>:<ivBase64>:<tagBase64>:<wrappedKeyBase64>:<ciphertextBase64>`
   *
   * @param text - The plaintext string to encrypt.
   * @returns The serialized compact ciphertext string.
   */
  async encryptText(
    text: string,
    aad: string = CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
  ): Promise<string> {
    const encrypted = await this.encryptPublicValue(text, aad);
    return `enc:v1:${encrypted.keyId}:${CryptoUtils.toBase64(encrypted.iv)}:${CryptoUtils.toBase64(encrypted.tag)}:${CryptoUtils.toBase64(encrypted.wrappedKey)}:${CryptoUtils.toBase64(encrypted.ciphertext)}`;
  }

  /**
   * Parses a serialized compact ciphertext string into its component parts.
   * Format: `enc:v1:<keyId>:<ivBase64>:<tagBase64>:<wrappedKeyBase64>:<ciphertextBase64>`
   *
   * @param value - The compact ciphertext string to parse.
   * @returns Parsed components or null if malformed or not matching the format.
   */
  public parseEncryptedText(value?: string | null): ParsedEncryptedText | null {
    if (!this.isEncryptedText(value)) {
      return null;
    }

    const parts = (value as string).split(':');
    // Minimum parts: 7 ('enc', 'v1', keyId, iv, tag, wrappedKey, ciphertext)
    if (parts.length < 7) {
      return null;
    }

    return {
      ciphertextBase64: parts[parts.length - 1],
      wrappedKeyBase64: parts[parts.length - 2],
      tagBase64: parts[parts.length - 3],
      ivBase64: parts[parts.length - 4],
      keyId: parts.slice(2, parts.length - 4).join(':'),
    };
  }

  /**
   * Decrypts a compact encrypted text string back to its original plaintext.
   *
   * Expects strictly null/empty or a valid compact ciphertext starting with `enc:v1:`.
   * Unencrypted strings are rejected (returning null) to enforce strict encryption at rest.
   * If decryption fails (e.g. key unwrapping error or corrupted tag), logs an error
   * and returns `null` rather than throwing to prevent blocking entire list queries.
   *
   * @param value - The compact ciphertext string (`enc:v1:...`) or null/empty.
   * @returns The decrypted plaintext string or null.
   */
  async decryptText(
    value?: string | null,
    aad: string = CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
  ): Promise<string | null> {
    if (!value || value.trim() === '') {
      return null;
    }

    if (!this.isEncryptedText(value)) {
      this.logger.warn(
        'Non-encrypted text passed to decryptText; rejecting unencrypted payload',
        {
          step: 'decrypt_text',
        },
      );
      return null;
    }

    const parsed = this.parseEncryptedText(value);
    if (!parsed) {
      this.logger.warn('Malformed compact encrypted text payload', {
        step: 'decrypt_text',
      });
      return null;
    }

    try {
      return await this.decryptValue(
        CryptoUtils.fromBase64(parsed.ciphertextBase64),
        CryptoUtils.fromBase64(parsed.ivBase64),
        CryptoUtils.fromBase64(parsed.tagBase64),
        CryptoUtils.fromBase64(parsed.wrappedKeyBase64),
        parsed.keyId,
        aad,
      );
    } catch (err) {
      this.logger.error('Failed to decrypt compact encrypted text', {
        step: 'decrypt_text',
        err: serializeError(err),
      });
      return null;
    }
  }

  /**
   * Decrypts a batch of compact encrypted text strings (`enc:v1:...`) in parallel.
   *
   * Deduplicates KMS key unwraps across items with identical wrapped keys,
   * performs AES-256-GCM decryptions concurrently, and preserves input order.
   * Invalid or failed items return `null` without throwing to maintain high availability.
   *
   * @param values - Array of compact ciphertext strings (`enc:v1:...`) or null/empty.
   * @returns Array of decrypted plaintext strings or nulls, corresponding 1-to-1 with input values.
   */
  async decryptBatch(
    values: (string | null | undefined)[],
    aad: string = CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
  ): Promise<(string | null)[]> {
    if (!values || values.length === 0) {
      return [];
    }

    const results: (string | null)[] = new Array<string | null>(
      values.length,
    ).fill(null);
    const validItems: {
      index: number;
      parsed: ParsedEncryptedText;
      keyComposite: string;
    }[] = [];

    const keyCompositeMap = new Map<
      string,
      { wrappedKeyBase64: string; keyId: string }
    >();

    for (let i = 0; i < values.length; i++) {
      const val = values[i];
      if (!val || val.trim() === '') {
        continue;
      }

      if (!this.isEncryptedText(val)) {
        this.logger.warn(
          'Non-encrypted text passed to decryptBatch; rejecting unencrypted payload',
          {
            step: 'decrypt_batch',
            index: i,
          },
        );
        continue;
      }

      const parsed = this.parseEncryptedText(val);
      if (!parsed) {
        this.logger.warn('Malformed compact encrypted text payload in batch', {
          step: 'decrypt_batch',
          index: i,
        });
        continue;
      }

      const keyComposite = `${parsed.keyId}:::${parsed.wrappedKeyBase64}`;
      validItems.push({ index: i, parsed, keyComposite });

      if (!keyCompositeMap.has(keyComposite)) {
        keyCompositeMap.set(keyComposite, {
          wrappedKeyBase64: parsed.wrappedKeyBase64,
          keyId: parsed.keyId,
        });
      }
    }

    if (validItems.length === 0) {
      return results;
    }

    // Step 2: Unwrap unique data keys concurrently (leveraging in-memory DEK cache)
    const unwrappedKeys = new Map<string, Buffer | null>();
    await Promise.all(
      Array.from(keyCompositeMap.entries()).map(
        async ([composite, { wrappedKeyBase64, keyId }]) => {
          try {
            const wrapped = Buffer.from(wrappedKeyBase64, 'base64');
            const dataKey = await this.keyManager.unwrapDataKey(wrapped, keyId);
            unwrappedKeys.set(composite, dataKey);
          } catch (err) {
            this.logger.error('Failed to unwrap data key for batch item', {
              step: 'decrypt_batch_unwrap',
              keyId,
              err: serializeError(err),
            });
            unwrappedKeys.set(composite, null);
          }
        },
      ),
    );

    // Step 3: Decrypt AES-256-GCM ciphertexts
    for (const item of validItems) {
      const dataKey = unwrappedKeys.get(item.keyComposite);
      if (!dataKey) {
        results[item.index] = null;
        continue;
      }

      try {
        const plaintext = decryptAesGcm(
          Buffer.from(item.parsed.ciphertextBase64, 'base64'),
          Buffer.from(item.parsed.ivBase64, 'base64'),
          Buffer.from(item.parsed.tagBase64, 'base64'),
          dataKey,
          aad,
        );
        results[item.index] = plaintext;
      } catch (err) {
        this.logger.error('Failed to decrypt batch item ciphertext', {
          step: 'decrypt_batch_aes',
          index: item.index,
          err: serializeError(err),
        });
        results[item.index] = null;
      }
    }

    return results;
  }

  /**
   * Determines whether a given value is a compact encrypted string matching `enc:v1:`.
   *
   * @param value - The string to test.
   * @returns True if the string starts with `enc:v1:`.
   */
  isEncryptedText(value?: string | null): boolean {
    return typeof value === 'string' && value.startsWith('enc:v1:');
  }
}
