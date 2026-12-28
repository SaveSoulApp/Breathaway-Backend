import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { SendNotificationRequestDto } from '../dto/request/send-notification.request.dto';
import { NotificationCategory } from '../enums/notification-category.enum';
import { NotificationType } from '../enums/notification-type.enum';

describe('SendNotificationRequestDto', () => {
  it('returns a clear error when neither userIds nor phoneNumbers is provided', async () => {
    const dto = plainToInstance(SendNotificationRequestDto, {
      type: NotificationType.SYSTEM_ALERT,
      category: NotificationCategory.SYSTEM,
    });

    const errors = await validate(dto);
    const messages = errors.flatMap((e) => Object.values(e.constraints ?? {}));

    expect(messages).toContain(
      'Either userIds or phoneNumbers must be provided',
    );
  });

  it('passes validation when phoneNumbers is provided without userIds', async () => {
    const dto = plainToInstance(SendNotificationRequestDto, {
      phoneNumbers: ['+919876543210'],
      type: NotificationType.SYSTEM_ALERT,
      category: NotificationCategory.SYSTEM,
    });

    const errors = await validate(dto);
    expect(errors).toHaveLength(0);
  });

  it('passes validation when userIds is provided without phoneNumbers', async () => {
    const dto = plainToInstance(SendNotificationRequestDto, {
      userIds: ['01J8VXYZ000000000000000001'],
      type: NotificationType.SYSTEM_ALERT,
      category: NotificationCategory.SYSTEM,
    });

    const errors = await validate(dto);
    expect(errors).toHaveLength(0);
  });
});
