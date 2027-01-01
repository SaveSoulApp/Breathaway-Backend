import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Test, TestingModule } from '@nestjs/testing';

import { ADMIN_TOTP_METADATA_KEY } from '@common/decorators/require-admin-totp.decorator';
import { SKIP_CLIENT_IDENTITY_META } from '@common/guards/client-identity.guard';
import { LoggerService } from '@core/logger';
import { AdminOidcAuthGuard } from '@modules/admin/guards/admin-oidc-auth.guard';

import { UserTimelineQueryRequestDto } from '../dto';
import { TimelineCategory } from '../enums';
import { UserTimelineController } from '../user-timeline.controller';
import { UserTimelineService } from '../user-timeline.service';

describe('UserTimelineController', () => {
  let controller: UserTimelineController;
  let userTimelineService: { getUserTimeline: jest.Mock };

  beforeEach(async () => {
    userTimelineService = {
      getUserTimeline: jest.fn(),
    };

    const mockLoggerService = {
      forContext: jest.fn().mockReturnValue({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [UserTimelineController],
      providers: [
        { provide: LoggerService, useValue: mockLoggerService },
        { provide: UserTimelineService, useValue: userTimelineService },
      ],
    })
      .overrideGuard(AdminOidcAuthGuard)
      .useValue({ canActivate: jest.fn().mockReturnValue(true) })
      .compile();

    controller = module.get<UserTimelineController>(UserTimelineController);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('enforces AdminOidcAuthGuard, @SkipClientIdentity(), and session TOTP step-up', () => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, UserTimelineController);
    const skipClientIdentity = Reflect.getMetadata(
      SKIP_CLIENT_IDENTITY_META,
      UserTimelineController,
    );
    const totpMeta = Reflect.getMetadata(
      ADMIN_TOTP_METADATA_KEY,
      UserTimelineController.prototype.getUserTimeline,
    );

    expect(guards).toContain(AdminOidcAuthGuard);
    expect(skipClientIdentity).toBe(true);
    expect(totpMeta).toEqual({ mode: 'session' });
  });

  it('delegates userId and query filters to UserTimelineService.getUserTimeline', async () => {
    const userId = '01JQ8ZC5X9T7VBN3KDME4RGWFA';
    const query: UserTimelineQueryRequestDto = {
      page: 1,
      limit: 25,
      categories: [TimelineCategory.MONETIZATION],
      search: 'RAZORPAY',
    };
    const expected = { data: [], meta: { total: 0 } };
    userTimelineService.getUserTimeline.mockResolvedValue(expected);

    const result = await controller.getUserTimeline(userId, query);

    expect(userTimelineService.getUserTimeline).toHaveBeenCalledWith(
      userId,
      query,
    );
    expect(result).toBe(expected);
  });
});
