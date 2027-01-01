import { MiddlewareConsumer, RequestMethod } from '@nestjs/common';

import { configureMiddleware } from '../../middlewares/middleware.config';
import { RequestIdMiddleware } from '../../middlewares/request-id.middleware';
import { TimezoneMiddleware } from '../../middlewares/timezone.middleware';

describe('configureMiddleware', () => {
  it('should apply RequestIdMiddleware and TimezoneMiddleware with proper exclusions for all routes', () => {
    // Arrange
    const forRoutesMock = jest.fn().mockReturnThis();
    const excludeMock = jest.fn().mockReturnValue({
      forRoutes: forRoutesMock,
    });
    const applyMock = jest.fn().mockReturnValue({
      exclude: excludeMock,
    });

    const consumerMock: MiddlewareConsumer = {
      apply: applyMock,
    };

    // Act
    configureMiddleware(consumerMock);

    // Assert
    expect(applyMock).toHaveBeenCalledWith(
      RequestIdMiddleware,
      TimezoneMiddleware,
    );
    expect(excludeMock).toHaveBeenCalled();

    const excludedRoutes = excludeMock.mock.calls[0] as Array<{
      path: string;
      method: RequestMethod;
    }>;

    expect(excludedRoutes).toEqual(
      expect.arrayContaining([
        { path: 'webhooks/*path', method: RequestMethod.ALL },
        { path: 'v1/webhooks/*path', method: RequestMethod.ALL },
        { path: 'api/v1/webhooks/*path', method: RequestMethod.ALL },
        { path: 'subscriptions/webhooks/*path', method: RequestMethod.ALL },
        { path: 'v1/subscriptions/webhooks/*path', method: RequestMethod.ALL },
        {
          path: 'api/v1/subscriptions/webhooks/*path',
          method: RequestMethod.ALL,
        },
        { path: 'preferences/unsubscribe', method: RequestMethod.GET },
        { path: 'preferences/unsubscribe', method: RequestMethod.POST },
        { path: 'v1/preferences/unsubscribe', method: RequestMethod.GET },
        { path: 'v1/preferences/unsubscribe', method: RequestMethod.POST },
        { path: 'api/v1/preferences/unsubscribe', method: RequestMethod.GET },
        { path: 'api/v1/preferences/unsubscribe', method: RequestMethod.POST },
      ]),
    );
    expect(forRoutesMock).toHaveBeenCalledWith('*');
  });
});
