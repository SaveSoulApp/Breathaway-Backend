import {
  InternalServerErrorException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { ConsentChannel } from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import { LoggerService } from '@core/logger';

import { UnsubscribeTokenService } from '../unsubscribe-token.service';

describe('UnsubscribeTokenService', () => {
  let service: UnsubscribeTokenService;
  let configValues: Record<string, unknown>;

  const createServiceWithConfig = async (
    overrides: Record<string, unknown>,
  ): Promise<UnsubscribeTokenService> => {
    configValues = {
      JWT_SECRET: 'super-secret-jwt-key-minimum-32-chars!!',
      UNSUBSCRIBE_TOKEN_TTL_DAYS: 90,
      ...overrides,
    };

    const loggerServiceMock = {
      forContext: jest.fn().mockReturnValue({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UnsubscribeTokenService,
        { provide: LoggerService, useValue: loggerServiceMock },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) => configValues[key]),
          },
        },
        { provide: ClsService, useValue: { get: jest.fn() } },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
      ],
    }).compile();

    return module.get<UnsubscribeTokenService>(UnsubscribeTokenService);
  };

  beforeEach(async () => {
    service = await createServiceWithConfig({});
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('generateToken & verifyToken', () => {
    it('generates and verifies a compact HMAC-SHA256 token using JWT_SECRET fallback', () => {
      const now = 1_700_000_000;
      const token = service.generateToken('01JUSERULID1234567890ABCD', now);

      expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

      const claims = service.verifyToken(token, now + 60);
      expect(claims).toEqual({
        v: 1,
        sub: '01JUSERULID1234567890ABCD',
        ch: ConsentChannel.EMAIL,
        purpose: 'email_unsubscribe',
        iat: now,
        exp: now + 90 * 86400,
      });
    });

    it('uses dedicated UNSUBSCRIBE_TOKEN_SECRET when configured', async () => {
      const dedicatedService = await createServiceWithConfig({
        UNSUBSCRIBE_TOKEN_SECRET: 'dedicated-unsubscribe-secret-32chars!',
      });

      const now = 1_700_000_000;
      const token = dedicatedService.generateToken('user-dedicated', now);

      // Should verify on the dedicated service
      expect(dedicatedService.verifyToken(token, now + 10).sub).toBe(
        'user-dedicated',
      );
      // Should reject on the JWT_SECRET-derived service
      expect(() => service.verifyToken(token, now + 10)).toThrow(
        UnauthorizedException,
      );
    });

    it('rejects missing, empty, oversized, or malformed tokens', () => {
      expect(() => service.verifyToken(undefined)).toThrow(
        UnauthorizedException,
      );
      expect(() => service.verifyToken('')).toThrow(UnauthorizedException);
      expect(() => service.verifyToken('not-a-valid-token')).toThrow(
        UnauthorizedException,
      );
      expect(() => service.verifyToken('a.b.c')).toThrow(UnauthorizedException);
      expect(() => service.verifyToken(`${'a'.repeat(1020)}.sig`)).toThrow(
        UnauthorizedException,
      );
    });

    it('rejects tokens with tampered payload or tampered signature', () => {
      const now = 1_700_000_000;
      const token = service.generateToken('user-1', now);
      const [payload, signature] = token.split('.');

      const tamperedPayload = Buffer.from(
        JSON.stringify({
          v: 1,
          sub: 'user-2',
          ch: ConsentChannel.EMAIL,
          purpose: 'email_unsubscribe',
          iat: now,
          exp: now + 86400,
        }),
        'utf8',
      ).toString('base64url');

      expect(() =>
        service.verifyToken(`${tamperedPayload}.${signature}`, now + 1),
      ).toThrow(UnauthorizedException);

      const flippedSig = `${signature.slice(0, -1)}${signature.endsWith('a') ? 'b' : 'a'}`;
      expect(() =>
        service.verifyToken(`${payload}.${flippedSig}`, now + 1),
      ).toThrow(UnauthorizedException);
    });

    it('rejects expired tokens', () => {
      const now = 1_700_000_000;
      const token = service.generateToken('user-expired', now);

      expect(() => service.verifyToken(token, now + 90 * 86400)).toThrow(
        UnauthorizedException,
      );
    });

    it('throws InternalServerErrorException when generating token with empty userId or missing secret', async () => {
      expect(() => service.generateToken('')).toThrow(
        InternalServerErrorException,
      );

      const unconfigured = await createServiceWithConfig({
        JWT_SECRET: '',
        UNSUBSCRIBE_TOKEN_SECRET: '',
      });

      expect(() => unconfigured.generateToken('user-1')).toThrow(
        InternalServerErrorException,
      );
      expect(() => unconfigured.verifyToken('abc.def')).toThrow(
        InternalServerErrorException,
      );
    });
  });
});
