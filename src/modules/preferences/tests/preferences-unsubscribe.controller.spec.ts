import {
  BadRequestException,
  HttpStatus,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { ConsentChannel } from '@prisma/client';
import { Request, Response } from 'express';
import { ClsService } from 'nestjs-cls';

import { SKIP_CLIENT_IDENTITY_META } from '@common/guards/client-identity.guard';
import { LoggerService } from '@core/logger';

import { UnsubscribeResponseDto } from '../dto';
import { PreferencesUnsubscribeController } from '../preferences-unsubscribe.controller';
import { PreferencesService } from '../preferences.service';

describe('PreferencesUnsubscribeController', () => {
  let controller: PreferencesUnsubscribeController;
  let preferencesService: { unsubscribeEmailByToken: jest.Mock };

  const createMockResponse = (): {
    res: Response;
    status: jest.Mock;
    type: jest.Mock;
    send: jest.Mock;
    json: jest.Mock;
  } => {
    const status = jest.fn();
    const type = jest.fn();
    const send = jest.fn();
    const json = jest.fn();

    const res = {
      status: status.mockImplementation(() => res),
      type: type.mockImplementation(() => res),
      send: send.mockImplementation(() => res),
      json: json.mockImplementation(() => res),
    } as unknown as Response;

    return { res, status, type, send, json };
  };

  beforeEach(async () => {
    const loggerServiceMock = {
      forContext: jest.fn().mockReturnValue({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
      }),
    };

    preferencesService = {
      unsubscribeEmailByToken: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [PreferencesUnsubscribeController],
      providers: [
        { provide: PreferencesService, useValue: preferencesService },
        { provide: LoggerService, useValue: loggerServiceMock },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) =>
              key === 'APP_URL' ? 'https://breathaway.app/app' : undefined,
            ),
          },
        },
        { provide: ClsService, useValue: { get: jest.fn() } },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
      ],
    }).compile();

    controller = module.get<PreferencesUnsubscribeController>(
      PreferencesUnsubscribeController,
    );
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('applies @SkipClientIdentity() at class level', () => {
    const isSkipped = Reflect.getMetadata(
      SKIP_CLIENT_IDENTITY_META,
      PreferencesUnsubscribeController,
    ) as boolean;
    expect(isSkipped).toBe(true);
  });

  describe('unsubscribeViaGet', () => {
    const successPayload: UnsubscribeResponseDto = {
      unsubscribed: true,
      channel: ConsentChannel.EMAIL,
      emailEnabled: false,
      alreadyUnsubscribed: false,
      message: 'You have been unsubscribed from BreathAway emails.',
    };

    it('returns styled HTML confirmation page when browser Accept prefers text/html', async () => {
      preferencesService.unsubscribeEmailByToken.mockResolvedValue(
        successPayload,
      );
      const req = {
        headers: { accept: 'text/html,application/xhtml+xml' },
        accepts: jest.fn().mockReturnValue('html'),
      } as unknown as Request;
      const mockRes = createMockResponse();

      await controller.unsubscribeViaGet('valid-token', req, mockRes.res);

      expect(preferencesService.unsubscribeEmailByToken).toHaveBeenCalledWith(
        'valid-token',
      );
      expect(mockRes.status).toHaveBeenCalledWith(HttpStatus.OK);
      expect(mockRes.type).toHaveBeenCalledWith('text/html; charset=utf-8');
      expect(mockRes.send).toHaveBeenCalledWith(
        expect.stringContaining('You Are Unsubscribed'),
      );
      expect(mockRes.send).toHaveBeenCalledWith(
        expect.stringContaining(
          'https://breathaway.app/app/settings/notifications',
        ),
      );
    });

    it('returns JSON payload when client accepts application/json', async () => {
      preferencesService.unsubscribeEmailByToken.mockResolvedValue(
        successPayload,
      );
      const req = {
        headers: { accept: 'application/json' },
        accepts: jest.fn().mockReturnValue('json'),
      } as unknown as Request;
      const mockRes = createMockResponse();

      await controller.unsubscribeViaGet('valid-token', req, mockRes.res);

      expect(mockRes.status).toHaveBeenCalledWith(HttpStatus.OK);
      expect(mockRes.json).toHaveBeenCalledWith(successPayload);
      expect(mockRes.send).not.toHaveBeenCalled();
    });

    it('renders HTML error page with status code when browser GET fails with HttpException', async () => {
      preferencesService.unsubscribeEmailByToken.mockRejectedValue(
        new UnauthorizedException('Invalid or expired unsubscribe token'),
      );
      const req = {
        headers: { accept: 'text/html' },
        accepts: jest.fn().mockReturnValue('html'),
      } as unknown as Request;
      const mockRes = createMockResponse();

      await controller.unsubscribeViaGet('bad-token', req, mockRes.res);

      expect(mockRes.status).toHaveBeenCalledWith(HttpStatus.UNAUTHORIZED);
      expect(mockRes.type).toHaveBeenCalledWith('text/html; charset=utf-8');
      expect(mockRes.send).toHaveBeenCalledWith(
        expect.stringContaining('Unable to Process Request'),
      );
    });

    it('renders 404 HTML page when user account is not found in browser GET', async () => {
      preferencesService.unsubscribeEmailByToken.mockRejectedValue(
        new NotFoundException('User account was not found'),
      );
      const req = {
        headers: { accept: 'text/html' },
        accepts: jest.fn().mockReturnValue('html'),
      } as unknown as Request;
      const mockRes = createMockResponse();

      await controller.unsubscribeViaGet('valid-token', req, mockRes.res);

      expect(mockRes.status).toHaveBeenCalledWith(HttpStatus.NOT_FOUND);
      expect(mockRes.send).toHaveBeenCalledWith(
        expect.stringContaining(
          'This account could not be found or has already been removed.',
        ),
      );
    });

    it('rethrows HttpException for JSON API clients so GlobalExceptionFilter handles RFC 7807 response', async () => {
      preferencesService.unsubscribeEmailByToken.mockRejectedValue(
        new BadRequestException('Unsubscribe token is required'),
      );
      const req = {
        headers: { accept: 'application/json' },
        accepts: jest.fn().mockReturnValue('json'),
      } as unknown as Request;
      const mockRes = createMockResponse();

      await expect(
        controller.unsubscribeViaGet('', req, mockRes.res),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('unsubscribeViaPost', () => {
    it('always returns 200 OK JSON for RFC 8058 mail-client POST requests', async () => {
      const payload: UnsubscribeResponseDto = {
        unsubscribed: true,
        channel: ConsentChannel.EMAIL,
        emailEnabled: false,
        alreadyUnsubscribed: true,
        message: 'You are already unsubscribed from BreathAway emails.',
      };
      preferencesService.unsubscribeEmailByToken.mockResolvedValue(payload);

      const req = {
        headers: {
          accept: 'text/html',
          'content-type': 'application/x-www-form-urlencoded',
        },
        accepts: jest.fn().mockReturnValue('html'),
      } as unknown as Request;
      const mockRes = createMockResponse();

      await controller.unsubscribeViaPost('valid-token', req, mockRes.res);

      expect(preferencesService.unsubscribeEmailByToken).toHaveBeenCalledWith(
        'valid-token',
      );
      expect(mockRes.status).toHaveBeenCalledWith(HttpStatus.OK);
      expect(mockRes.json).toHaveBeenCalledWith(payload);
      expect(mockRes.send).not.toHaveBeenCalled();
    });
  });
});
