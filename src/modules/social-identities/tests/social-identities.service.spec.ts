import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { ClsService } from 'nestjs-cls';

import { LoggerService } from '@core/logger';
import { HttpClientService } from '@infrastructure/http';

import {
  MissingSocialIdentityConfigException,
  SocialIdentityApiException,
  SocialIdentityNetworkException,
} from '../application/exceptions';
import { SocialidentitiesService } from '../social-identities.service';

describe('SocialidentitiesService', () => {
  let service: SocialidentitiesService;
  let configService: jest.Mocked<ConfigService>;
  let httpClient: { get: jest.Mock; isAxiosError: jest.Mock };
  let contextualLogger: {
    log: jest.Mock;
    warn: jest.Mock;
    error: jest.Mock;
    debug: jest.Mock;
    info: jest.Mock;
    event: jest.Mock;
    verbose: jest.Mock;
  };

  beforeEach(async () => {
    contextualLogger = {
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      info: jest.fn(),
      event: jest.fn(),
      verbose: jest.fn(),
    };

    const logger = {
      forContext: jest.fn().mockReturnValue(contextualLogger),
    };

    httpClient = {
      get: jest.fn(),
      isAxiosError: jest.fn().mockReturnValue(false),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: ClsService, useValue: { get: jest.fn() } },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        SocialidentitiesService,
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: HttpClientService, useValue: httpClient },
        { provide: LoggerService, useValue: logger },
      ],
    }).compile();

    service = module.get<SocialidentitiesService>(SocialidentitiesService);
    configService = module.get(ConfigService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('verifyInstagramIdentity', () => {
    it('should throw MissingSocialIdentityConfigException if INSTAGRAM_ACCESS_TOKEN is not defined', async () => {
      configService.get.mockReturnValue(undefined);

      await expect(
        service.verifyInstagramIdentity(null, 'test-id'),
      ).rejects.toThrow(MissingSocialIdentityConfigException);

      expect(contextualLogger.error).toHaveBeenCalledWith(
        'INSTAGRAM_ACCESS_TOKEN not configured',
        expect.objectContaining({ step: 'config_check' }),
      );
    });

    it('should throw SocialIdentityApiException if Instagram API returns an error', async () => {
      configService.get.mockReturnValue('valid-token');
      const axiosErr = {
        isAxiosError: true,
        response: {
          status: 400,
          data: { error: { message: 'Invalid token' } },
        },
      };
      httpClient.isAxiosError.mockReturnValue(true);
      httpClient.get.mockRejectedValue(axiosErr);

      await expect(
        service.verifyInstagramIdentity(null, 'test-id'),
      ).rejects.toThrow(SocialIdentityApiException);

      expect(contextualLogger.warn).toHaveBeenCalledWith(
        'Instagram API returned an error response',
        expect.objectContaining({
          apiStatus: 400,
          apiErrorMessage: 'Invalid token',
        }),
      );
    });

    it('should throw SocialIdentityApiException if Instagram API returns an error without a message', async () => {
      configService.get.mockReturnValue('valid-token');
      const axiosErr = {
        isAxiosError: true,
        response: {
          status: 400,
          data: {},
        },
      };
      httpClient.isAxiosError.mockReturnValue(true);
      httpClient.get.mockRejectedValue(axiosErr);

      await expect(
        service.verifyInstagramIdentity(null, 'test-id'),
      ).rejects.toThrow(
        new SocialIdentityApiException(
          'Instagram API Error: Failed to verify Instagram identity',
        ),
      );
    });

    it('should throw SocialIdentityNetworkException if network request fails completely', async () => {
      configService.get.mockReturnValue('valid-token');
      httpClient.isAxiosError.mockReturnValue(false);
      httpClient.get.mockRejectedValue(new Error('Network error'));

      await expect(
        service.verifyInstagramIdentity(null, 'test-id'),
      ).rejects.toThrow(SocialIdentityNetworkException);

      expect(contextualLogger.error).toHaveBeenCalledWith(
        'Network or unexpected error calling Instagram API',
        expect.objectContaining({ step: 'api_call' }),
      );
    });

    it('should map and return data successfully using Authorization Bearer header without token in URL', async () => {
      configService.get.mockReturnValue('valid-token');

      const apiResponseData = {
        id: '123',
        name: 'Test Name',
        username: 'test_username',
        profile_pic: 'http://example.com/pic.jpg',
        is_verified_user: true,
        follower_count: 500,
        is_user_follow_business: false,
        is_business_follow_user: false,
      };

      httpClient.get.mockResolvedValue({ status: 200, data: apiResponseData });

      const result = await service.verifyInstagramIdentity(null, '123');

      expect(result).toEqual({
        id: '123',
        name: 'Test Name',
        username: 'test_username',
        profilePic: 'http://example.com/pic.jpg',
        isVerifiedUser: true,
        followerCount: 500,
        isUserFollowBusiness: false,
        isBusinessFollowUser: false,
        platform: 'instagram',
      });

      expect(httpClient.get).toHaveBeenCalledWith(
        'https://graph.facebook.com/123',
        {
          params: {
            fields:
              'id,name,username,profile_pic,is_verified_user,follower_count,is_user_follow_business,is_business_follow_user',
          },
          headers: {
            Authorization: 'Bearer valid-token',
          },
        },
      );
    });

    it('should URL-encode instagramId when constructing the Graph API request URL', async () => {
      configService.get.mockReturnValue('valid-token');
      httpClient.get.mockResolvedValue({ status: 200, data: { id: '123' } });

      await service.verifyInstagramIdentity(null, '123?extra=param');

      expect(httpClient.get).toHaveBeenCalledWith(
        'https://graph.facebook.com/123%3Fextra%3Dparam',
        expect.objectContaining({
          headers: { Authorization: 'Bearer valid-token' },
        }),
      );
    });
  });
});
