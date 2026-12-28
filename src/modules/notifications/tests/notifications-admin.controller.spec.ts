import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { ClsService } from 'nestjs-cls';

import { LoggerService } from '@core/logger';
import { AdminOidcAuthGuard } from '@modules/admin/guards/admin-oidc-auth.guard';

import {
  SendNotificationRequestDto,
  SendNotificationResponseDto,
} from '../dto';
import { NotificationCategory } from '../enums/notification-category.enum';
import { NotificationChannel } from '../enums/notification-channel.enum';
import { NotificationType } from '../enums/notification-type.enum';
import { NotificationsAdminController } from '../notifications-admin.controller';
import { NotificationsService } from '../notifications.service';

describe('NotificationsAdminController', () => {
  let controller: NotificationsAdminController;
  let service: jest.Mocked<NotificationsService>;

  beforeEach(async () => {
    const contextualLogger = {
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      verbose: jest.fn(),
    };

    const logger = {
      forContext: jest.fn().mockReturnValue(contextualLogger),
    };

    const mockService = {
      dispatch: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [NotificationsAdminController],
      providers: [
        { provide: ClsService, useValue: { get: jest.fn() } },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        { provide: NotificationsService, useValue: mockService },
        { provide: LoggerService, useValue: logger },
      ],
    })
      .overrideGuard(AdminOidcAuthGuard)
      .useValue({ canActivate: jest.fn(() => true) })
      .compile();

    controller = module.get<NotificationsAdminController>(
      NotificationsAdminController,
    );
    service = module.get(NotificationsService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('send', () => {
    it('should successfully dispatch a notification request and return SendNotificationResponseDto', async () => {
      const dto: SendNotificationRequestDto = {
        userIds: ['user-1'],
        channels: [NotificationChannel.PUSH],
        title: 'Test Notification',
        body: 'This is a test notification.',
        type: NotificationType.SYSTEM_ALERT,
        category: NotificationCategory.SYSTEM,
      };

      service.dispatch.mockResolvedValue(1);

      const result: SendNotificationResponseDto = await controller.send(dto);

      expect(service.dispatch).toHaveBeenCalledWith(dto);
      expect(result).toEqual({
        success: true,
        message: 'Notification dispatch requested for 1 users',
        userCount: 1,
      });
    });

    it('should dispatch a notification targeted by phoneNumbers and countryCode', async () => {
      const dto: SendNotificationRequestDto = {
        phoneNumbers: ['9876543210'],
        countryCode: '+91',
        channels: [NotificationChannel.WHATSAPP],
        type: NotificationType.WELCOME,
        category: NotificationCategory.SYSTEM,
      };

      service.dispatch.mockResolvedValue(1);

      const result: SendNotificationResponseDto = await controller.send(dto);

      expect(service.dispatch).toHaveBeenCalledWith(dto);
      expect(result).toEqual({
        success: true,
        message: 'Notification dispatch requested for 1 users',
        userCount: 1,
      });
    });

    it('should propagate error when dispatch fails without duplicate local error handling', async () => {
      const dto: SendNotificationRequestDto = {
        userIds: ['user-1'],
        channels: [NotificationChannel.PUSH],
        title: 'Test Notification',
        body: 'This is a test notification.',
        type: NotificationType.SYSTEM_ALERT,
        category: NotificationCategory.SYSTEM,
      };

      const dispatchError = new Error('Pub/Sub queue unavailable');
      service.dispatch.mockRejectedValue(dispatchError);

      await expect(controller.send(dto)).rejects.toThrow(dispatchError);
      expect(service.dispatch).toHaveBeenCalledWith(dto);
    });
  });
});
