import { ConfigService } from '@nestjs/config';

import { isProductionEnvironment } from '@common/utils/env.utils';

describe('env.utils', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('isProductionEnvironment', () => {
    it('returns false when configService is undefined', () => {
      // Arrange & Act
      const result = isProductionEnvironment(undefined);

      // Assert
      expect(result).toBe(false);
    });

    it('returns true when NODE_ENV is production', () => {
      // Arrange
      const configService = {
        get: jest.fn((key: string) =>
          key === 'NODE_ENV' ? 'production' : 'local',
        ),
      } as unknown as ConfigService;

      // Act
      const result = isProductionEnvironment(configService);

      // Assert
      expect(result).toBe(true);
    });

    it('returns true when DEPLOYMENT_ENV is production even if NODE_ENV is development', () => {
      // Arrange
      const configService = {
        get: jest.fn((key: string) =>
          key === 'DEPLOYMENT_ENV' ? 'production' : 'development',
        ),
      } as unknown as ConfigService;

      // Act
      const result = isProductionEnvironment(configService);

      // Assert
      expect(result).toBe(true);
    });

    it('returns false when neither NODE_ENV nor DEPLOYMENT_ENV is production', () => {
      // Arrange
      const configService = {
        get: jest.fn(() => 'development'),
      } as unknown as ConfigService;

      // Act
      const result = isProductionEnvironment(configService);

      // Assert
      expect(result).toBe(false);
    });
  });
});
