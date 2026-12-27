import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { deleteApp } from 'firebase-admin/app';
import {
  type DecodedIdToken,
  type UserRecord,
  getAuth,
} from 'firebase-admin/auth';
import { getMessaging } from 'firebase-admin/messaging';
import { ClsService } from 'nestjs-cls';

import { LoggerService } from '@core/logger';

import { FirebaseService } from '../firebase.service';

const mockAuth = {
  verifyIdToken: jest.fn(),
  getUser: jest.fn(),
  getUserByPhoneNumber: jest.fn(),
  getUserByEmail: jest.fn(),
  deleteUser: jest.fn(),
};

const mockMessaging = {
  send: jest.fn(),
  sendEachForMulticast: jest.fn(),
};

const mockDeleteApp = jest.fn().mockResolvedValue(undefined);

jest.mock('firebase-admin/app', () => ({
  deleteApp: (...args: unknown[]) => mockDeleteApp(...args),
}));

jest.mock('firebase-admin/auth', () => ({
  getAuth: jest.fn(() => mockAuth),
}));

jest.mock('firebase-admin/messaging', () => ({
  getMessaging: jest.fn(() => mockMessaging),
}));

describe('FirebaseService', () => {
  let service: FirebaseService;

  const mockConfigService = {
    get: jest.fn(),
  };

  const mockLoggerService = {
    log: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    forContext: jest.fn().mockReturnThis(),
  };

  const mockFirebaseApp = {
    name: 'test-firebase-app',
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    mockDeleteApp.mockResolvedValue(undefined);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: ClsService, useValue: { get: jest.fn() } },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        FirebaseService,
        {
          provide: ConfigService,
          useValue: mockConfigService,
        },
        {
          provide: LoggerService,
          useValue: mockLoggerService,
        },
        {
          provide: 'FIREBASE_ADMIN_APP',
          useValue: mockFirebaseApp,
        },
      ],
    }).compile();

    service = module.get<FirebaseService>(FirebaseService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('onModuleDestroy', () => {
    it('should delete the firebase app instance', async () => {
      await service.onModuleDestroy();
      expect(mockDeleteApp).toHaveBeenCalledWith(mockFirebaseApp);
    });

    it('should handle app deletion errors without throwing', async () => {
      mockDeleteApp.mockRejectedValueOnce(new Error('Delete failed'));
      await expect(service.onModuleDestroy()).resolves.not.toThrow();
    });
  });

  describe('getMessaging', () => {
    it('should return messaging instance', () => {
      const result = service.getMessaging();
      expect(result).toBe(mockMessaging);
      expect(getMessaging).toHaveBeenCalledWith(mockFirebaseApp);
    });
  });

  describe('verifyIdToken', () => {
    it('should verify valid token', async () => {
      const mockDecodedToken = {
        uid: 'test-uid',
        email: 'test@example.com',
      } as unknown as DecodedIdToken;
      mockAuth.verifyIdToken.mockResolvedValue(mockDecodedToken);

      const result = await service.verifyIdToken('valid-token');

      expect(result).toEqual(mockDecodedToken);
      expect(getAuth).toHaveBeenCalledWith(mockFirebaseApp);
      expect(mockAuth.verifyIdToken).toHaveBeenCalledWith('valid-token', true);
    });

    it('should throw UnauthorizedException for invalid token', async () => {
      mockAuth.verifyIdToken.mockRejectedValue(new Error('Invalid token'));

      await expect(service.verifyIdToken('invalid-token')).rejects.toThrow(
        new UnauthorizedException('Invalid Firebase ID token'),
      );
    });
  });

  describe('getUser', () => {
    it('should get user by UID', async () => {
      const mockUser = {
        uid: 'test-uid',
        email: 'test@example.com',
        displayName: 'Test User',
      } as unknown as UserRecord;
      mockAuth.getUser.mockResolvedValue(mockUser);

      const result = await service.getUser('test-uid');

      expect(result).toEqual(mockUser);
      expect(mockAuth.getUser).toHaveBeenCalledWith('test-uid');
    });

    it('should throw UnauthorizedException when user not found', async () => {
      mockAuth.getUser.mockRejectedValue(new Error('User not found'));

      await expect(service.getUser('non-existent-uid')).rejects.toThrow(
        new UnauthorizedException('Firebase user not found'),
      );
    });
  });

  describe('validateFirebaseToken', () => {
    const mockDecodedToken = {
      uid: 'test-uid',
      email: 'test@example.com',
      firebase: {
        sign_in_provider: 'password',
      },
    } as unknown as DecodedIdToken;

    it('should validate token with matching UID', async () => {
      mockAuth.verifyIdToken.mockResolvedValue(mockDecodedToken);

      const result = await service.validateFirebaseToken(
        'test-uid',
        'valid-token',
      );

      expect(result.decodedToken).toEqual(mockDecodedToken);
      expect(result.authMethod).toBeDefined();
      expect(mockAuth.verifyIdToken).toHaveBeenCalledWith('valid-token', true);
    });

    it('should validate token with context', async () => {
      mockAuth.verifyIdToken.mockResolvedValue(mockDecodedToken);

      const result = await service.validateFirebaseToken(
        'test-uid',
        'valid-token',
        'signup',
      );

      expect(result.decodedToken).toEqual(mockDecodedToken);
    });

    it('should throw UnauthorizedException for UID mismatch', async () => {
      mockAuth.verifyIdToken.mockResolvedValue({
        ...mockDecodedToken,
        uid: 'different-uid',
      });

      await expect(
        service.validateFirebaseToken('test-uid', 'valid-token'),
      ).rejects.toThrow(new UnauthorizedException('UID does not match token'));
    });

    it('should throw UnauthorizedException for UID mismatch with context', async () => {
      mockAuth.verifyIdToken.mockResolvedValue({
        ...mockDecodedToken,
        uid: 'different-uid',
      });

      await expect(
        service.validateFirebaseToken('test-uid', 'valid-token', 'signin'),
      ).rejects.toThrow(
        new UnauthorizedException('UID does not match token [signin]'),
      );
    });

    it('should handle expired token error', async () => {
      mockAuth.verifyIdToken.mockRejectedValue({
        errorInfo: { code: 'auth/id-token-expired' },
      });

      await expect(
        service.validateFirebaseToken('test-uid', 'expired-token'),
      ).rejects.toThrow(
        new UnauthorizedException('Firebase ID token has expired'),
      );
    });

    it('should handle revoked token error', async () => {
      mockAuth.verifyIdToken.mockRejectedValue({
        errorInfo: { code: 'auth/id-token-revoked' },
      });

      await expect(
        service.validateFirebaseToken('test-uid', 'revoked-token'),
      ).rejects.toThrow(
        new UnauthorizedException('Firebase ID token has been revoked'),
      );
    });

    it('should handle invalid token format error', async () => {
      mockAuth.verifyIdToken.mockRejectedValue({
        errorInfo: { code: 'auth/argument-error' },
      });

      await expect(
        service.validateFirebaseToken('test-uid', 'malformed-token'),
      ).rejects.toThrow(
        new UnauthorizedException('Invalid Firebase ID token format'),
      );
    });

    it('should handle invalid token error', async () => {
      mockAuth.verifyIdToken.mockRejectedValue({
        errorInfo: { code: 'auth/invalid-id-token' },
      });

      await expect(
        service.validateFirebaseToken('test-uid', 'invalid-token'),
      ).rejects.toThrow(new UnauthorizedException('Invalid Firebase ID token'));
    });

    it('should handle unknown Firebase error codes', async () => {
      mockAuth.verifyIdToken.mockRejectedValue({
        errorInfo: { code: 'auth/unknown-error' },
      });

      await expect(
        service.validateFirebaseToken('test-uid', 'token'),
      ).rejects.toThrow(
        new UnauthorizedException(
          'Firebase authentication failed: auth/unknown-error',
        ),
      );
    });

    it('should handle generic errors', async () => {
      mockAuth.verifyIdToken.mockRejectedValue(new Error('Generic error'));

      await expect(
        service.validateFirebaseToken('test-uid', 'token'),
      ).rejects.toThrow(
        new UnauthorizedException('Invalid Firebase authentication'),
      );
    });

    it('should include context in error messages', async () => {
      mockAuth.verifyIdToken.mockRejectedValue({
        errorInfo: { code: 'auth/id-token-expired' },
      });

      await expect(
        service.validateFirebaseToken('test-uid', 'token', 'addPhone'),
      ).rejects.toThrow(
        new UnauthorizedException('Firebase ID token has expired [addPhone]'),
      );
    });

    it('should rethrow UnauthorizedException as-is', async () => {
      const customError = new UnauthorizedException('Custom error');
      mockAuth.verifyIdToken.mockRejectedValue(customError);

      await expect(
        service.validateFirebaseToken('test-uid', 'token'),
      ).rejects.toThrow(customError);
    });
  });

  describe('getUserByPhoneNumber', () => {
    it('should return user record if user exists', async () => {
      const mockRecord = { uid: 'phone-uid' } as UserRecord;
      mockAuth.getUserByPhoneNumber.mockResolvedValue(mockRecord);

      const result = await service.getUserByPhoneNumber('+919876543210');
      expect(result).toBe(mockRecord);
      expect(mockAuth.getUserByPhoneNumber).toHaveBeenCalledWith(
        '+919876543210',
      );
    });

    it('should return null if user is not found in firebase', async () => {
      mockAuth.getUserByPhoneNumber.mockRejectedValue({
        code: 'auth/user-not-found',
      });

      const result = await service.getUserByPhoneNumber('+919876543210');
      expect(result).toBeNull();
    });

    it('should log error and rethrow on non-404 Firebase Admin failure', async () => {
      const internalErr = Object.assign(new Error('Firebase timeout'), {
        code: 'auth/internal-error',
      });
      mockAuth.getUserByPhoneNumber.mockRejectedValue(internalErr);

      await expect(
        service.getUserByPhoneNumber('+919876543210'),
      ).rejects.toThrow(internalErr);
      expect(mockLoggerService.error).toHaveBeenCalledWith(
        'Failed to fetch Firebase user by phone number',
        expect.objectContaining({ step: 'get_user_by_phone' }),
      );
    });
  });

  describe('getUserByEmail', () => {
    it('should return user record if user exists', async () => {
      const mockRecord = { uid: 'email-uid' } as UserRecord;
      mockAuth.getUserByEmail.mockResolvedValue(mockRecord);

      const result = await service.getUserByEmail('user@example.com');
      expect(result).toBe(mockRecord);
      expect(mockAuth.getUserByEmail).toHaveBeenCalledWith('user@example.com');
    });

    it('should return null if email is not found in firebase', async () => {
      mockAuth.getUserByEmail.mockRejectedValue({
        code: 'auth/user-not-found',
      });

      const result = await service.getUserByEmail('user@example.com');
      expect(result).toBeNull();
    });

    it('should log error and rethrow on non-404 Firebase Admin email lookup failure', async () => {
      const internalErr = Object.assign(new Error('Firebase unavailable'), {
        code: 'auth/internal-error',
      });
      mockAuth.getUserByEmail.mockRejectedValue(internalErr);

      await expect(service.getUserByEmail('user@example.com')).rejects.toThrow(
        internalErr,
      );
      expect(mockLoggerService.error).toHaveBeenCalledWith(
        'Failed to fetch Firebase user by email',
        expect.objectContaining({ step: 'get_user_by_email' }),
      );
    });
  });

  describe('deleteUser', () => {
    it('should successfully delete user from firebase', async () => {
      mockAuth.deleteUser.mockResolvedValue(undefined);

      await expect(service.deleteUser('test-uid')).resolves.not.toThrow();
      expect(mockAuth.deleteUser).toHaveBeenCalledWith('test-uid');
    });

    it('should silently handle auth/user-not-found error', async () => {
      mockAuth.deleteUser.mockRejectedValue({
        code: 'auth/user-not-found',
      });

      await expect(service.deleteUser('test-uid')).resolves.not.toThrow();
    });

    it('should throw error on unexpected failure', async () => {
      mockAuth.deleteUser.mockRejectedValue(
        new Error('Firebase network error'),
      );

      await expect(service.deleteUser('test-uid')).rejects.toThrow(
        'Firebase network error',
      );
    });
  });
});
