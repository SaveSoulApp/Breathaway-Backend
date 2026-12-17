import { lastValueFrom } from 'rxjs';

import { CRYPTO_AAD } from '@core/crypto/crypto.constants';
import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import {
  DecryptionInterceptor,
  DECRYPT_RESPONSE_FIELDS_KEY,
  DecryptResponse,
} from '@common/interceptors/decryption.interceptor';

import {
  createMockCallHandler,
  createMockExecutionContext,
} from '../mocks/execution-context.mock';

describe('DecryptionInterceptor', () => {
  let interceptor: DecryptionInterceptor;
  let identityCryptoServiceMock: jest.Mocked<IdentityCryptoService>;

  beforeEach(() => {
    identityCryptoServiceMock = {
      isEncryptedText: jest
        .fn()
        .mockImplementation(
          (val?: string | null) =>
            typeof val === 'string' && val.startsWith('enc:v1:'),
        ),
      decryptText: jest.fn().mockImplementation((val?: string | null) => {
        if (!val || !val.startsWith('enc:v1:')) return Promise.resolve(null);
        return Promise.resolve(val.replace('enc:v1:', 'decrypted:'));
      }),
      decryptBatch: jest
        .fn()
        .mockImplementation((values: (string | null | undefined)[]) => {
          return Promise.resolve(
            values.map((v) =>
              v && v.startsWith('enc:v1:')
                ? v.replace('enc:v1:', 'decrypted:')
                : null,
            ),
          );
        }),
    } as unknown as jest.Mocked<IdentityCryptoService>;

    interceptor = new DecryptionInterceptor(identityCryptoServiceMock);
  });

  it('should pass through untouched when handler/class has no @DecryptResponse metadata', async () => {
    const context = createMockExecutionContext();
    const payload = {
      firstName: 'enc:v1:should-not-decrypt-without-decorator',
    };
    const callHandler = createMockCallHandler(payload);

    const resultObservable = interceptor.intercept(context, callHandler);
    const result = await lastValueFrom(resultObservable);

    expect(result).toEqual(payload);
    expect(identityCryptoServiceMock.decryptBatch).not.toHaveBeenCalled();
  });

  it('should decrypt only explicitly allowlisted fields via Reflector metadata with bound AAD', async () => {
    const fieldMap = {
      firstName: CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
      lastName: CRYPTO_AAD.USER_PROFILE_LAST_NAME,
    };

    class DummyController {
      @DecryptResponse(fieldMap)
      handle() {}
    }

    const context = createMockExecutionContext(
      {},
      {},
      DummyController.prototype.handle,
      DummyController,
    );
    const payload = {
      id: 'profile-1',
      firstName: 'enc:v1:encrypted-first',
      lastName: 'enc:v1:encrypted-last',
      unlistedSecret: 'enc:v1:must-stay-encrypted',
      bio: 'Public bio',
    };
    const callHandler = createMockCallHandler(payload);

    const resultObservable = interceptor.intercept(context, callHandler);
    const result = (await lastValueFrom(resultObservable)) as typeof payload;

    expect(result).toEqual({
      id: 'profile-1',
      firstName: 'decrypted:encrypted-first',
      lastName: 'decrypted:encrypted-last',
      unlistedSecret: 'enc:v1:must-stay-encrypted',
      bio: 'Public bio',
    });
    expect(identityCryptoServiceMock.decryptBatch).toHaveBeenCalledWith(
      ['enc:v1:encrypted-first'],
      CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
    );
    expect(identityCryptoServiceMock.decryptBatch).toHaveBeenCalledWith(
      ['enc:v1:encrypted-last'],
      CRYPTO_AAD.USER_PROFILE_LAST_NAME,
    );
  });

  it('should decrypt nested dot-paths across paginated { data: [...] } responses and deduplicate identical strings', async () => {
    const sharedEncrypted = 'enc:v1:shared-name';
    const payload = {
      data: [
        {
          id: 'match-1',
          me: { firstName: sharedEncrypted },
          otherUser: {
            firstName: 'enc:v1:other-1',
            label: 'enc:v1:label-1',
          },
        },
        {
          id: 'match-2',
          me: { firstName: sharedEncrypted },
          otherUser: {
            firstName: 'enc:v1:other-2',
            label: 'Plain Label',
          },
        },
      ],
      meta: { total: 2 },
    };

    const result = await interceptor.decryptPayload(payload, {
      'me.firstName': CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
      'otherUser.firstName': CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
      'otherUser.label': CRYPTO_AAD.LIKE_LABEL,
    });

    expect(result.data[0].me.firstName).toBe('decrypted:shared-name');
    expect(result.data[1].me.firstName).toBe('decrypted:shared-name');
    expect(result.data[0].otherUser.firstName).toBe('decrypted:other-1');
    expect(result.data[1].otherUser.firstName).toBe('decrypted:other-2');
    expect(result.data[0].otherUser.label).toBe('decrypted:label-1');
    expect(result.data[1].otherUser.label).toBe('Plain Label');

    expect(identityCryptoServiceMock.decryptBatch).toHaveBeenCalledWith(
      [sharedEncrypted, 'enc:v1:other-1', 'enc:v1:other-2'],
      CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
    );
    expect(identityCryptoServiceMock.decryptBatch).toHaveBeenCalledWith(
      ['enc:v1:label-1'],
      CRYPTO_AAD.LIKE_LABEL,
    );
  });

  it('should guard against cyclic object references and Date/Buffer instances', async () => {
    const now = new Date();
    const buffer = Buffer.from('test-buffer');
    const cyclic: Record<string, unknown> = {
      createdAt: now,
      raw: buffer,
      firstName: 'enc:v1:alice',
    };
    cyclic.self = cyclic;

    const result = await interceptor.decryptPayload(cyclic, {
      firstName: CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
      'self.firstName': CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
      'self.self.firstName': CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
    });

    expect(result.createdAt).toBe(now);
    expect(result.raw).toBe(buffer);
    expect(result.firstName).toBe('decrypted:alice');
    expect(identityCryptoServiceMock.decryptBatch).toHaveBeenCalledTimes(1);
    expect(identityCryptoServiceMock.decryptBatch).toHaveBeenCalledWith(
      ['enc:v1:alice'],
      CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
    );
  });

  it('should not attempt decryption or throw errors for invalid, missing, primitive, or forbidden prototype paths', async () => {
    const payload = {
      firstName: 'enc:v1:alice',
      count: 42,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      me: {
        firstName: 'enc:v1:me-alice',
      },
    };

    const result = await interceptor.decryptPayload(payload, {
      '': CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
      '.': CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
      'me..firstName': CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
      nonExistent: CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
      'nonExistent.nested.field': CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
      'count.nested': CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
      'createdAt.nested': CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
      '__proto__.firstName': CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
      'constructor.prototype.firstName': CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
      'me.constructor.name': CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
      toString: CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
    });

    expect(result).toEqual(payload);
    expect(identityCryptoServiceMock.decryptBatch).not.toHaveBeenCalled();
  });

  it('should skip decryption when path depth exceeds MAX_TRAVERSAL_DEPTH or contains nested cycles', async () => {
    let deep: Record<string, unknown> = {
      secret: 'enc:v1:too-deep',
    };
    const deepPathSegments = ['secret'];
    for (let i = 0; i < 18; i++) {
      deep = { child: deep };
      deepPathSegments.unshift('child');
    }

    const nodeA: Record<string, unknown> = { firstName: 'enc:v1:nested' };
    const nodeB: Record<string, unknown> = { backToA: nodeA };
    nodeA.b = nodeB;
    deep.loop = nodeA;

    const result = await interceptor.decryptPayload(deep, {
      [deepPathSegments.join('.')]: CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
      'loop.b.backToA.firstName': CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
    });

    expect(result).toBe(deep);
    expect(identityCryptoServiceMock.decryptBatch).not.toHaveBeenCalled();
  });

  it('should handle duplicate object references in arrays and null decryption fallbacks cleanly', async () => {
    identityCryptoServiceMock.decryptBatch.mockResolvedValueOnce([null]);
    const shared = { firstName: 'enc:v1:tampered' };
    const payload = [shared, shared];

    const result = await interceptor.decryptPayload(payload, {
      firstName: CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
    });

    expect(identityCryptoServiceMock.decryptBatch).toHaveBeenCalledTimes(1);
    expect(identityCryptoServiceMock.decryptBatch).toHaveBeenCalledWith(
      ['enc:v1:tampered'],
      CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
    );
    expect(result).toEqual([{ firstName: null }, { firstName: null }]);
  });

  it('should expose DecryptResponse decorator with metadata', () => {
    class TestClass {
      @DecryptResponse({ firstName: CRYPTO_AAD.USER_PROFILE_FIRST_NAME })
      testMethod() {}
    }

    const meta = Reflect.getMetadata(
      DECRYPT_RESPONSE_FIELDS_KEY,
      TestClass.prototype.testMethod,
    ) as Record<string, string>;

    expect(meta).toEqual({ firstName: CRYPTO_AAD.USER_PROFILE_FIRST_NAME });
  });
});
