import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { serializeError } from '@common/utils/error.utils';
import { maskIdentifierValue } from '@common/utils/identity.utils';
import { BaseService } from '@core/base';
import { LOG_EVENT, LoggerService } from '@core/logger';
import { HttpClientService } from '@infrastructure/http';
import { AuditActionType } from '@modules/audit/dto';
import { DomainException } from '@shared/domain/exceptions/domain.exception';

import {
  MissingSocialIdentityConfigException,
  SocialIdentityApiException,
  SocialIdentityNetworkException,
} from './application/exceptions';
import { SocialIdentityResponseDto } from './dto';

interface InstagramGraphApiResponse {
  id?: string;
  name?: string;
  username?: string;
  profile_pic?: string;
  is_verified_user?: boolean;
  follower_count?: number;
  is_user_follow_business?: boolean;
  is_business_follow_user?: boolean;
  error?: { message?: string };
}

/**
 * Integrates with third-party social platforms to verify that a claimed
 * identity belongs to a real, active account.
 *
 * Currently supports Instagram via the Instagram Graph API using `HttpClientService`
 * with bounded request timeouts, CLS distributed trace propagation, and Bearer header auth.
 */
@Injectable()
export class SocialidentitiesService extends BaseService {
  constructor(
    logger: LoggerService,
    private readonly configService: ConfigService,
    private readonly httpClient: HttpClientService,
  ) {
    super(logger);
  }

  /**
   * Fetches and validates an Instagram account against the Graph API,
   * returning a normalised profile snapshot.
   *
   * @param userId - ID of the authenticated user initiating verification, or
   *                 `null` to skip audit logging.
   * @param instagramId - The Instagram user ID (numeric string) to verify.
   * @returns A normalised profile DTO including follower count, verification
   *   badge, and mutual follow status relative to the business account.
   * @throws {MissingSocialIdentityConfigException} When `INSTAGRAM_ACCESS_TOKEN` is
   *   absent from the environment configuration.
   * @throws {SocialIdentityApiException} When the Graph API responds with an HTTP error.
   * @throws {SocialIdentityNetworkException} When a network or unexpected error occurs
   *   while communicating with the Graph API.
   */
  async verifyInstagramIdentity(
    userId: string | null,
    instagramId: string,
  ): Promise<SocialIdentityResponseDto> {
    const ctx = { instagramId, hasUserId: userId !== null };
    this.logger.log('Instagram identity verification started', {
      ...ctx,
      step: 'init',
    });

    const accessToken = this.configService
      .get<string>('INSTAGRAM_ACCESS_TOKEN')
      ?.trim();
    if (!accessToken) {
      this.logger.error('INSTAGRAM_ACCESS_TOKEN not configured', {
        ...ctx,
        step: 'config_check',
      });
      throw new MissingSocialIdentityConfigException();
    }
    this.logger.debug('Config check passed', { ...ctx, step: 'config_check' });

    const url = `https://graph.facebook.com/${encodeURIComponent(instagramId)}`;

    try {
      this.logger.debug('Calling Instagram Graph API', {
        ...ctx,
        step: 'api_call',
      });
      const response = await this.httpClient.get<InstagramGraphApiResponse>(
        url,
        {
          params: {
            fields:
              'id,name,username,profile_pic,is_verified_user,follower_count,is_user_follow_business,is_business_follow_user',
          },
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
        },
      );
      const data = response.data;

      this.logger.debug('Instagram API call succeeded', {
        ...ctx,
        step: 'api_call',
        apiStatus: response.status,
        isVerifiedUser: data.is_verified_user ?? false,
      });

      if (userId) {
        this.emitAuditLog({
          actionType: AuditActionType.SOCIAL_IDENTITY_VERIFIED,
          userId: userId,
          metadata: {
            platform: 'instagram',
            maskedPlatformId: maskIdentifierValue(instagramId),
          },
        });
      }

      this.logger.event(LOG_EVENT.SOCIAL_IDENTITY_VERIFIED, {
        ...ctx,
      });

      return {
        id: data.id,
        name: data.name,
        username: data.username,
        profilePic: data.profile_pic,
        isVerifiedUser: data.is_verified_user,
        followerCount: data.follower_count,
        isUserFollowBusiness: data.is_user_follow_business,
        isBusinessFollowUser: data.is_business_follow_user,
        platform: 'instagram',
      } as SocialIdentityResponseDto;
    } catch (err) {
      if (err instanceof DomainException) throw err;

      if (this.httpClient.isAxiosError(err) && err.response) {
        const errorData = err.response.data as
          | InstagramGraphApiResponse
          | undefined;
        const apiErrorMessage = errorData?.error?.message ?? 'unknown';
        this.logger.warn('Instagram API returned an error response', {
          ...ctx,
          step: 'api_call',
          apiStatus: err.response.status,
          apiErrorMessage,
        });
        const errorMessage =
          errorData?.error?.message || 'Failed to verify Instagram identity';
        throw new SocialIdentityApiException(
          `Instagram API Error: ${errorMessage}`,
        );
      }

      this.logger.error('Network or unexpected error calling Instagram API', {
        ...ctx,
        step: 'api_call',
        err: serializeError(err),
      });
      throw new SocialIdentityNetworkException();
    }
  }
}
