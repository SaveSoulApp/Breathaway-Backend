import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { IdentityType } from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import { CRYPTO_AAD } from '@core/crypto/crypto.constants';
import * as cryptoUtils from '@core/crypto/crypto.utils';
import { IKeyManager } from '@core/kms/key-manager.interface';
import { LoggerService } from '@core/logger';

import { IdentityCryptoService } from './identity-crypto.service';

jest.mock('@core/crypto/crypto.utils', () => {
  const actual = jest.requireActual('@core/crypto/crypto.utils');
  return {
    ...actual,
    generateDataKey: jest.fn(),
    encryptAesGcm: jest.fn(),
    decryptAesGcm: jest.fn(),
  };
});

describe('IdentityCryptoService', () => {
  let service: IdentityCryptoService;
  let keyManager: jest.Mocked<IKeyManager>;
  let loggerService: jest.Mocked<LoggerService>;

  beforeEach(async () => {
    loggerService = {
      forContext: jest.fn().mockReturnThis(),
      log: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn(),
      verbose: jest.fn(),
    } as unknown as jest.Mocked<LoggerService>;

    keyManager = {
      wrapDataKey: jest.fn(),
      unwrapDataKey: jest.fn(),
      computeHash: jest.fn(),
      getCurrentKeyId: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: ClsService, useValue: { get: jest.fn() } },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        IdentityCryptoService,
        { provide: LoggerService, useValue: loggerService },
        { provide: 'KEY_MANAGER', useValue: keyManager },
      ],
    }).compile();

    service = module.get<IdentityCryptoService>(IdentityCryptoService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('maskPublicValue', () => {
    it('should mask phone number correctly preserving first 2 and last 4 digits', () => {
      const masked = service.maskPublicValue(
        '+919876543210',
        IdentityType.PHONE,
      );
      expect(masked).toBe('+91••••3210');
    });

    it('should mask short phone number with asterisks', () => {
      const masked = service.maskPublicValue('123456', IdentityType.PHONE);
      expect(masked).toBe('••••');
    });

    it('should mask email correctly', () => {
      const masked = service.maskPublicValue(
        'testuser@example.com',
        IdentityType.EMAIL,
      );
      expect(masked).toBe('t••••r@example.com');
    });

    it('should handle email without domain gracefully', () => {
      const masked = service.maskPublicValue('testuser', IdentityType.EMAIL);
      expect(masked).toBe('••••');
    });

    it('should mask generic string correctly', () => {
      const masked = service.maskPublicValue(
        'genericvalue',
        'UNKNOWN' as unknown as IdentityType,
      );
      expect(masked).toBe('g••••ue');
    });
  });

  describe('encryptPublicValue', () => {
    it('should encrypt public value and return expected structure', async () => {
      const fakeDataKey = Buffer.from('data-key');
      const fakeWrappedKey = Buffer.from('wrapped-key');
      const fakeCiphertext = Buffer.from('ciphertext');
      const fakeIv = Buffer.from('iv');
      const fakeTag = Buffer.from('tag');

      (cryptoUtils.generateDataKey as jest.Mock).mockReturnValue(fakeDataKey);
      keyManager.wrapDataKey.mockResolvedValue({
        wrappedKey: fakeWrappedKey,
        keyId: 'test-key-id',
      });
      (cryptoUtils.encryptAesGcm as jest.Mock).mockReturnValue({
        ciphertext: fakeCiphertext,
        iv: fakeIv,
        tag: fakeTag,
      });

      const result = await service.encryptPublicValue('test-value');

      expect(result).toEqual({
        ciphertext: fakeCiphertext,
        iv: fakeIv,
        tag: fakeTag,
        wrappedKey: fakeWrappedKey,
        keyId: 'test-key-id',
      });

      expect(cryptoUtils.generateDataKey).toHaveBeenCalled();
      expect(keyManager.wrapDataKey).toHaveBeenCalledWith(fakeDataKey);
      expect(cryptoUtils.encryptAesGcm).toHaveBeenCalledWith(
        'test-value',
        fakeDataKey,
        CRYPTO_AAD.IDENTITY_PUBLIC_VALUE,
      );
    });
  });

  describe('decryptPublicValue', () => {
    it('should decrypt public value correctly', async () => {
      const fakeDataKey = Buffer.from('data-key');

      keyManager.unwrapDataKey.mockResolvedValue(fakeDataKey);
      (cryptoUtils.decryptAesGcm as jest.Mock).mockReturnValue(
        'decrypted-value',
      );

      const data = {
        publicValueCiphertext: Buffer.from('ciphertext'),
        publicValueIv: Buffer.from('iv'),
        publicValueTag: Buffer.from('tag'),
        publicValueWrappedKey: Buffer.from('wrapped-key'),
        publicValueKeyId: 'test-key-id',
      };

      const result = await service.decryptPublicValue(data);

      expect(result).toBe('decrypted-value');
      expect(keyManager.unwrapDataKey).toHaveBeenCalledWith(
        data.publicValueWrappedKey,
        data.publicValueKeyId,
      );
      expect(cryptoUtils.decryptAesGcm).toHaveBeenCalledWith(
        data.publicValueCiphertext,
        data.publicValueIv,
        data.publicValueTag,
        fakeDataKey,
        CRYPTO_AAD.IDENTITY_PUBLIC_VALUE,
      );
    });
  });

  describe('processPublicValue', () => {
    it('should process public value returning hash, ciphertext, and masked value', async () => {
      const fakeHash = Buffer.from('fake-hash-32-bytes-mock-hash-123');
      keyManager.computeHash.mockResolvedValue(fakeHash);

      jest.spyOn(service, 'encryptPublicValue').mockResolvedValue({
        ciphertext: Buffer.from('cipher'),
        iv: Buffer.from('iv'),
        tag: Buffer.from('tag'),
        wrappedKey: Buffer.from('wrapped'),
        keyId: 'key-id',
      });

      const result = await service.processPublicValue(
        ' TEST@example.com ',
        IdentityType.EMAIL,
      );

      expect(result).toEqual({
        publicValueHash: fakeHash,
        publicValueCiphertext: Buffer.from('cipher'),
        publicValueIv: Buffer.from('iv'),
        publicValueTag: Buffer.from('tag'),
        publicValueWrappedKey: Buffer.from('wrapped'),
        publicValueKeyId: 'key-id',
        publicValueMasked: 't••••t@example.com',
      });
      expect(keyManager.computeHash).toHaveBeenCalledWith('test@example.com');
      expect(service.encryptPublicValue).toHaveBeenCalledWith(
        'test@example.com',
      );
    });
  });

  describe('processPlatformId', () => {
    it('should process platform id returning hash and ciphertext structure', async () => {
      const fakeHash = Buffer.from('fake-hash-32-bytes-mock-hash-123');
      keyManager.computeHash.mockResolvedValue(fakeHash);

      jest.spyOn(service, 'encryptPlatformId').mockResolvedValue({
        ciphertext: Buffer.from('cipher'),
        iv: Buffer.from('iv'),
        tag: Buffer.from('tag'),
        wrappedKey: Buffer.from('wrapped'),
        keyId: 'key-id',
      });

      const result = await service.processPlatformId(' PLATFORM-ID-123 ');

      expect(result).toEqual({
        platformIdHash: fakeHash,
        platformIdCiphertext: Buffer.from('cipher'),
        platformIdIv: Buffer.from('iv'),
        platformIdTag: Buffer.from('tag'),
        platformIdWrappedKey: Buffer.from('wrapped'),
        platformIdKeyId: 'key-id',
      });
      expect(keyManager.computeHash).toHaveBeenCalledWith('platform-id-123');
      expect(service.encryptPlatformId).toHaveBeenCalledWith('platform-id-123');
    });
  });

  describe('encryptPlatformId', () => {
    it('should encrypt platform id correctly', async () => {
      const fakeDataKey = Buffer.from('data-key');
      const fakeWrappedKey = Buffer.from('wrapped-key');
      const fakeCiphertext = Buffer.from('ciphertext');
      const fakeIv = Buffer.from('iv');
      const fakeTag = Buffer.from('tag');

      (cryptoUtils.generateDataKey as jest.Mock).mockReturnValue(fakeDataKey);
      keyManager.wrapDataKey.mockResolvedValue({
        wrappedKey: fakeWrappedKey,
        keyId: 'test-key-id',
      });
      (cryptoUtils.encryptAesGcm as jest.Mock).mockReturnValue({
        ciphertext: fakeCiphertext,
        iv: fakeIv,
        tag: fakeTag,
      });

      const result = await service.encryptPlatformId('platform-id');

      expect(result).toEqual({
        ciphertext: fakeCiphertext,
        iv: fakeIv,
        tag: fakeTag,
        wrappedKey: fakeWrappedKey,
        keyId: 'test-key-id',
      });
    });
  });

  describe('decryptPlatformId', () => {
    it('should decrypt platform id correctly', async () => {
      const fakeDataKey = Buffer.from('data-key');

      keyManager.unwrapDataKey.mockResolvedValue(fakeDataKey);
      (cryptoUtils.decryptAesGcm as jest.Mock).mockReturnValue(
        'decrypted-platform-id',
      );

      const data = {
        platformIdCiphertext: Buffer.from('ciphertext'),
        platformIdIv: Buffer.from('iv'),
        platformIdTag: Buffer.from('tag'),
        platformIdWrappedKey: Buffer.from('wrapped-key'),
        platformIdKeyId: 'test-key-id',
      };

      const result = await service.decryptPlatformId(data);

      expect(result).toBe('decrypted-platform-id');
      expect(keyManager.unwrapDataKey).toHaveBeenCalledWith(
        data.platformIdWrappedKey,
        data.platformIdKeyId,
      );
      expect(cryptoUtils.decryptAesGcm).toHaveBeenCalledWith(
        data.platformIdCiphertext,
        data.platformIdIv,
        data.platformIdTag,
        fakeDataKey,
        CRYPTO_AAD.IDENTITY_PLATFORM_ID,
      );
    });
  });

  describe('computeHash', () => {
    it('should compute hash using key manager', async () => {
      const fakeHash = Buffer.from('computed-hash');
      keyManager.computeHash.mockResolvedValue(fakeHash);
      const result = await service.computeHash('input-string');
      expect(result).toBe(fakeHash);
      expect(keyManager.computeHash).toHaveBeenCalledWith('input-string');
    });
  });

  describe('compact text encryption', () => {
    describe('encryptText', () => {
      it('should encrypt text and format as enc:v1:<keyId>:<iv>:<tag>:<wrappedKey>:<ciphertext>', async () => {
        const fakeDataKey = Buffer.from('data-key');
        const fakeWrappedKey = Buffer.from('wrapped-key');
        const fakeCiphertext = Buffer.from('ciphertext');
        const fakeIv = Buffer.from('iv');
        const fakeTag = Buffer.from('tag');

        (cryptoUtils.generateDataKey as jest.Mock).mockReturnValue(fakeDataKey);
        keyManager.wrapDataKey.mockResolvedValue({
          wrappedKey: fakeWrappedKey,
          keyId: 'key-v1',
        });
        (cryptoUtils.encryptAesGcm as jest.Mock).mockReturnValue({
          ciphertext: fakeCiphertext,
          iv: fakeIv,
          tag: fakeTag,
        });

        const result = await service.encryptText('Angela from gym');

        const expected = `enc:v1:key-v1:${fakeIv.toString('base64')}:${fakeTag.toString('base64')}:${fakeWrappedKey.toString('base64')}:${fakeCiphertext.toString('base64')}`;
        expect(result).toBe(expected);
      });
    });

    describe('decryptText', () => {
      it('should return null for null, undefined, or empty strings', async () => {
        expect(await service.decryptText(null)).toBeNull();
        expect(await service.decryptText(undefined)).toBeNull();
        expect(await service.decryptText('')).toBeNull();
        expect(await service.decryptText('   ')).toBeNull();
      });

      it('should return null and warn if string does not start with enc:v1:', async () => {
        const result = await service.decryptText('Angela');
        expect(result).toBeNull();
      });

      it('should decrypt valid enc:v1 compact string correctly', async () => {
        const fakeDataKey = Buffer.from('data-key');
        const ivB64 = Buffer.from('iv').toString('base64');
        const tagB64 = Buffer.from('tag').toString('base64');
        const wrappedKeyB64 = Buffer.from('wrapped-key').toString('base64');
        const ciphertextB64 = Buffer.from('ciphertext').toString('base64');

        keyManager.unwrapDataKey.mockResolvedValue(fakeDataKey);
        (cryptoUtils.decryptAesGcm as jest.Mock).mockReturnValue(
          'Angela from gym',
        );

        const compact = `enc:v1:key-v1:${ivB64}:${tagB64}:${wrappedKeyB64}:${ciphertextB64}`;
        const result = await service.decryptText(compact);

        expect(result).toBe('Angela from gym');
        expect(keyManager.unwrapDataKey).toHaveBeenCalledWith(
          Buffer.from(wrappedKeyB64, 'base64'),
          'key-v1',
        );
      });

      it('should handle keyIds containing colons gracefully', async () => {
        const fakeDataKey = Buffer.from('data-key');
        const ivB64 = Buffer.from('iv').toString('base64');
        const tagB64 = Buffer.from('tag').toString('base64');
        const wrappedKeyB64 = Buffer.from('wrapped-key').toString('base64');
        const ciphertextB64 = Buffer.from('ciphertext').toString('base64');

        keyManager.unwrapDataKey.mockResolvedValue(fakeDataKey);
        (cryptoUtils.decryptAesGcm as jest.Mock).mockReturnValue('Angela');

        const compact = `enc:v1:projects/123/locations/global/keyRings/ring:${ivB64}:${tagB64}:${wrappedKeyB64}:${ciphertextB64}`;
        const result = await service.decryptText(compact);

        expect(result).toBe('Angela');
        expect(keyManager.unwrapDataKey).toHaveBeenCalledWith(
          Buffer.from(wrappedKeyB64, 'base64'),
          'projects/123/locations/global/keyRings/ring',
        );
      });

      it('should return null for malformed enc:v1 payload with fewer than 7 segments', async () => {
        const result = await service.decryptText('enc:v1:key-v1:short');
        expect(result).toBeNull();
      });

      it('should catch decryption errors, log them, and return null safely', async () => {
        const ivB64 = Buffer.from('iv').toString('base64');
        const tagB64 = Buffer.from('tag').toString('base64');
        const wrappedKeyB64 = Buffer.from('wrapped-key').toString('base64');
        const ciphertextB64 = Buffer.from('ciphertext').toString('base64');

        keyManager.unwrapDataKey.mockRejectedValue(new Error('KMS error'));

        const compact = `enc:v1:key-v1:${ivB64}:${tagB64}:${wrappedKeyB64}:${ciphertextB64}`;
        const result = await service.decryptText(compact);

        expect(result).toBeNull();
      });
    });

    describe('parseEncryptedText', () => {
      it('should return null for non-encrypted strings or null', () => {
        expect(service.parseEncryptedText(null)).toBeNull();
        expect(service.parseEncryptedText('plain-text')).toBeNull();
        expect(service.parseEncryptedText('enc:v1:too:short')).toBeNull();
      });

      it('should parse valid compact encrypted text including composite keyId', () => {
        const parsed = service.parseEncryptedText(
          'enc:v1:gcp:kms:key:ivVal:tagVal:wrapVal:cipherVal',
        );
        expect(parsed).toEqual({
          keyId: 'gcp:kms:key',
          ivBase64: 'ivVal',
          tagBase64: 'tagVal',
          wrappedKeyBase64: 'wrapVal',
          ciphertextBase64: 'cipherVal',
        });
      });
    });

    describe('decryptBatch', () => {
      it('should return an empty array when given an empty array', async () => {
        const result = await service.decryptBatch([]);
        expect(result).toEqual([]);
      });

      it('should return null for null, undefined, empty, or unencrypted items', async () => {
        const result = await service.decryptBatch([
          null,
          undefined,
          '',
          '   ',
          'plaintext',
          'enc:v1:short',
        ]);
        expect(result).toEqual([null, null, null, null, null, null]);
      });

      it('should decrypt a batch in original order and deduplicate KMS unwrap calls for identical wrapped keys', async () => {
        const fakeDataKey1 = Buffer.from('data-key-1');
        const fakeDataKey2 = Buffer.from('data-key-2');
        const ivB64 = Buffer.from('iv').toString('base64');
        const tagB64 = Buffer.from('tag').toString('base64');
        const wrappedKeyB64_1 = Buffer.from('wrapped-key-1').toString('base64');
        const wrappedKeyB64_2 = Buffer.from('wrapped-key-2').toString('base64');
        const ciphertextB64_1 = Buffer.from('ciphertext-1').toString('base64');
        const ciphertextB64_2 = Buffer.from('ciphertext-2').toString('base64');
        const ciphertextB64_3 = Buffer.from('ciphertext-3').toString('base64');

        keyManager.unwrapDataKey.mockImplementation(
          (wrapped: Buffer, keyId: string) => {
            if (wrapped.toString('base64') === wrappedKeyB64_1) {
              return Promise.resolve(fakeDataKey1);
            }
            return Promise.resolve(fakeDataKey2);
          },
        );

        (cryptoUtils.decryptAesGcm as jest.Mock).mockImplementation(
          (ciphertext: Buffer, iv: Buffer, tag: Buffer, dataKey: Buffer) => {
            if (ciphertext.toString('base64') === ciphertextB64_1) {
              return 'Alice';
            }
            if (ciphertext.toString('base64') === ciphertextB64_2) {
              return 'Bob';
            }
            if (ciphertext.toString('base64') === ciphertextB64_3) {
              return 'Charlie';
            }
            return 'Unknown';
          },
        );

        // item 1 and item 3 share wrappedKeyB64_1 (same key)
        const item1 = `enc:v1:key-1:${ivB64}:${tagB64}:${wrappedKeyB64_1}:${ciphertextB64_1}`;
        const item2 = `enc:v1:key-2:${ivB64}:${tagB64}:${wrappedKeyB64_2}:${ciphertextB64_2}`;
        const item3 = `enc:v1:key-1:${ivB64}:${tagB64}:${wrappedKeyB64_1}:${ciphertextB64_3}`;

        const results = await service.decryptBatch([
          item1,
          null,
          item2,
          'plaintext',
          item3,
        ]);

        expect(results).toEqual(['Alice', null, 'Bob', null, 'Charlie']);

        // Verify deduplication: unwrapDataKey should be called only TWICE (once for key-1, once for key-2)
        expect(keyManager.unwrapDataKey).toHaveBeenCalledTimes(2);
      });

      it('should handle partial KMS unwrap failures gracefully without failing the entire batch', async () => {
        const fakeDataKey2 = Buffer.from('data-key-2');
        const ivB64 = Buffer.from('iv').toString('base64');
        const tagB64 = Buffer.from('tag').toString('base64');
        const wrappedKeyB64_1 = Buffer.from('wrapped-key-1').toString('base64');
        const wrappedKeyB64_2 = Buffer.from('wrapped-key-2').toString('base64');
        const ciphertextB64_1 = Buffer.from('ciphertext-1').toString('base64');
        const ciphertextB64_2 = Buffer.from('ciphertext-2').toString('base64');

        keyManager.unwrapDataKey.mockImplementation(
          (wrapped: Buffer, keyId: string) => {
            if (wrapped.toString('base64') === wrappedKeyB64_1) {
              return Promise.reject(new Error('KMS error on key 1'));
            }
            return Promise.resolve(fakeDataKey2);
          },
        );

        (cryptoUtils.decryptAesGcm as jest.Mock).mockReturnValue('Bob');

        const item1 = `enc:v1:key-1:${ivB64}:${tagB64}:${wrappedKeyB64_1}:${ciphertextB64_1}`;
        const item2 = `enc:v1:key-2:${ivB64}:${tagB64}:${wrappedKeyB64_2}:${ciphertextB64_2}`;

        const results = await service.decryptBatch([item1, item2]);

        expect(results).toEqual([null, 'Bob']);
      });

      it('should handle partial AES-GCM decryption errors gracefully', async () => {
        const fakeDataKey = Buffer.from('data-key');
        const ivB64 = Buffer.from('iv').toString('base64');
        const tagB64 = Buffer.from('tag').toString('base64');
        const wrappedKeyB64 = Buffer.from('wrapped-key').toString('base64');
        const ciphertextB64_1 = Buffer.from('corrupt').toString('base64');
        const ciphertextB64_2 = Buffer.from('valid').toString('base64');

        keyManager.unwrapDataKey.mockResolvedValue(fakeDataKey);

        (cryptoUtils.decryptAesGcm as jest.Mock).mockImplementation(
          (ciphertext: Buffer) => {
            if (ciphertext.toString('base64') === ciphertextB64_1) {
              throw new Error(
                'Unsupported state or unable to authenticate data',
              );
            }
            return 'DecryptedValid';
          },
        );

        const item1 = `enc:v1:key-1:${ivB64}:${tagB64}:${wrappedKeyB64}:${ciphertextB64_1}`;
        const item2 = `enc:v1:key-1:${ivB64}:${tagB64}:${wrappedKeyB64}:${ciphertextB64_2}`;

        const results = await service.decryptBatch([item1, item2]);

        expect(results).toEqual([null, 'DecryptedValid']);
      });
    });

    describe('isEncryptedText', () => {
      it('should return true for enc:v1: prefixed strings', () => {
        expect(service.isEncryptedText('enc:v1:key:iv:tag:wrap:cipher')).toBe(
          true,
        );
      });

      it('should return false for plaintext or non-string inputs', () => {
        expect(service.isEncryptedText('Angela')).toBe(false);
        expect(service.isEncryptedText(null)).toBe(false);
        expect(service.isEncryptedText(undefined)).toBe(false);
      });
    });
  });
});
