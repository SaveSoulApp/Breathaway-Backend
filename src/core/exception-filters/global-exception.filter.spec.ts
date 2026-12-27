import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ArgumentsHost } from '@nestjs/common';
import { GlobalExceptionFilter } from './global-exception.filter';
import { LoggerService } from '@core/logger';
import { IdentityAlreadyVerifiedException } from '@modules/identities/application/exceptions';
import { ProfileAlreadyExistsException } from '../../modules/profiles/application/exceptions/profile-already-exists.exception';

function mockArgumentsHost(
  mockResponse: object,
  url = '/test-path',
  method = 'GET',
): ArgumentsHost {
  return {
    switchToHttp: () => ({
      getResponse: () => mockResponse,
      getRequest: () => ({ url, method }),
    }),
  } as unknown as ArgumentsHost;
}

describe('GlobalExceptionFilter', () => {
  let filter: GlobalExceptionFilter;
  let mockResponse: { status: jest.Mock; json: jest.Mock; type: jest.Mock };
  let loggerMock: ReturnType<jest.Mocked<LoggerService>['forContext']>;

  const clsMock = {
    isActive: jest.fn().mockReturnValue(true),
    get: jest.fn().mockReturnValue('test-request-id'),
  };

  beforeEach(() => {
    mockResponse = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
      type: jest.fn().mockReturnThis(),
    };
    loggerMock = {
      warn: jest.fn(),
      error: jest.fn(),
      info: jest.fn(),
      debug: jest.fn(),
      log: jest.fn(),
    } as any;

    const loggerServiceMock = {
      forContext: jest.fn().mockReturnValue(loggerMock),
    } as unknown as jest.Mocked<LoggerService>;

    filter = new GlobalExceptionFilter(
      loggerServiceMock,
      { get: jest.fn().mockReturnValue('test') } as any, // NODE_ENV = 'test'
      clsMock as any,
    );
  });

  afterEach(() => jest.clearAllMocks());

  describe('RFC 7807 shape', () => {
    it('should set Content-Type to application/problem+json', () => {
      // Arrange
      const exception = new NotFoundException('Not found');
      // Act
      filter.catch(exception, mockArgumentsHost(mockResponse));
      // Assert
      expect(mockResponse.type).toHaveBeenCalledWith(
        'application/problem+json',
      );
    });

    it('should include requestId from CLS in the response', () => {
      filter.catch(new NotFoundException('x'), mockArgumentsHost(mockResponse));
      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({ requestId: 'test-request-id' }),
      );
    });
  });

  describe('HttpException', () => {
    it('should map NotFoundException to RFC 7807 404 shape', () => {
      // Arrange
      const exception = new NotFoundException('Profile not found');
      // Act
      filter.catch(exception, mockArgumentsHost(mockResponse));
      // Assert
      expect(mockResponse.status).toHaveBeenCalledWith(404);
      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'NOT_FOUND',
          title: 'Not Found',
          status: 404,
          detail: 'Profile not found',
          instance: '/test-path',
        }),
      );
      expect(loggerMock.warn).toHaveBeenCalled();
      expect(loggerMock.error).not.toHaveBeenCalled();
    });

    it('should preserve invalid_params for class-validator errors', () => {
      // Arrange — ValidationPipe produces this shape
      const exception = new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        message: ['email must be an email', 'firstName should not be empty'],
      });
      // Act
      filter.catch(exception, mockArgumentsHost(mockResponse));
      // Assert
      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({
          detail: 'One or more fields failed validation.',
          invalid_params: [
            'email must be an email',
            'firstName should not be empty',
          ],
        }),
      );
    });
  });

  describe('DomainException', () => {
    it('should map a domain exception via the registry', () => {
      // Arrange
      const exception = new ProfileAlreadyExistsException('user-123');
      // Act
      filter.catch(exception, mockArgumentsHost(mockResponse));
      // Assert
      expect(mockResponse.status).toHaveBeenCalledWith(409);
      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'CONFLICT',
          status: 409,
        }),
      );
    });

    it('should use custom exception.code as problem+json type when provided', () => {
      // Arrange
      const exception = new IdentityAlreadyVerifiedException(
        'You already have a verified Instagram identity',
      );
      // Act
      filter.catch(exception, mockArgumentsHost(mockResponse));
      // Assert
      expect(mockResponse.status).toHaveBeenCalledWith(409);
      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'IDENTITY_ALREADY_VERIFIED',
          status: 409,
          detail: 'You already have a verified Instagram identity',
        }),
      );
    });
  });

  describe('Unexpected error', () => {
    it('should return 500 RFC 7807 shape and log at error level', () => {
      const exception = new Error('Database exploded');
      filter.catch(exception, mockArgumentsHost(mockResponse));

      expect(mockResponse.status).toHaveBeenCalledWith(500);
      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'INTERNAL_SERVER_ERROR',
          status: 500,
        }),
      );
      expect(loggerMock.error).toHaveBeenCalledWith(
        exception,
        expect.objectContaining({
          statusCode: 500,
          requestId: 'test-request-id',
        }),
      );
    });

    it('should sanitize detail in production for 5xx', () => {
      // Arrange — production instance
      const prodFilter = new GlobalExceptionFilter(
        { forContext: jest.fn().mockReturnValue(loggerMock) } as any,
        { get: jest.fn().mockReturnValue('production') } as any,
        clsMock as any,
      );
      // Act
      prodFilter.catch(
        new Error('Sensitive internal detail'),
        mockArgumentsHost(mockResponse),
      );
      // Assert
      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({
          detail: 'An unexpected error occurred.',
        }),
      );
    });

    it('should NOT sanitize 4xx detail in production', () => {
      // Arrange — 4xx in production should still return the real message
      const prodFilter = new GlobalExceptionFilter(
        { forContext: jest.fn().mockReturnValue(loggerMock) } as any,
        { get: jest.fn().mockReturnValue('production') } as any,
        clsMock as any,
      );
      // Act
      prodFilter.catch(
        new NotFoundException('Profile not found'),
        mockArgumentsHost(mockResponse),
      );
      // Assert
      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({
          detail: 'Profile not found', // NOT sanitized — 4xx, not 5xx
        }),
      );
    });
  });

  describe('PII scrubbing in logs (LOG-02)', () => {
    it('should scrub PII from message and invalidParams when logging 4xx client errors', () => {
      const exception = new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        message: [
          'user customer@example.com is invalid',
          'call +919876543210 rejected',
        ],
      });

      filter.catch(exception, mockArgumentsHost(mockResponse));

      expect(loggerMock.warn).toHaveBeenCalledWith(
        expect.stringContaining('Request failed: GET /test-path'),
        expect.objectContaining({
          statusCode: 400,
          invalidParams: [
            'user [REDACTED_EMAIL] is invalid',
            'call [REDACTED_PHONE] rejected',
          ],
        }),
      );
    });

    it('should scrub PII from error message and stack when logging 5xx errors', () => {
      const exception = new Error(
        'Failed to connect to database for user test@domain.com',
      );
      exception.stack =
        'Error: Failed to connect to database for user test@domain.com\n' +
        '    at Query.run (/app/db.ts:10:20?token=tok_secret123)';

      filter.catch(exception, mockArgumentsHost(mockResponse));

      expect(loggerMock.error).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Failed to connect to database for user [REDACTED_EMAIL]',
          stack: expect.not.stringContaining('test@domain.com'),
        }),
        expect.objectContaining({
          statusCode: 500,
        }),
      );
      const loggedError = (loggerMock.error as jest.Mock).mock
        .calls[0][0] as Error;
      expect(loggedError.stack).toContain('token=[REDACTED]');
    });

    it('should scrub sensitive query parameters from request URL in response instance and logs', () => {
      const exception = new NotFoundException('Not found');
      const host = {
        switchToHttp: () => ({
          getResponse: () => mockResponse,
          getRequest: () => ({
            url: '/api/v1/auth/callback?token=secret_jwt&email=user@example.com',
            method: 'GET',
          }),
        }),
      } as any;

      filter.catch(exception, host);

      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({
          instance:
            '/api/v1/auth/callback?token=[REDACTED]&email=[REDACTED_EMAIL]',
        }),
      );
      expect(loggerMock.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'Request failed: GET /api/v1/auth/callback?token=[REDACTED]&email=[REDACTED_EMAIL]',
        ),
        expect.any(Object),
      );
    });

    it('should sanitize 5xx detail when DEPLOYMENT_ENV is production even if NODE_ENV is not', () => {
      const prodFilter = new GlobalExceptionFilter(
        { forContext: jest.fn().mockReturnValue(loggerMock) } as any,
        {
          get: jest.fn((key: string) =>
            key === 'DEPLOYMENT_ENV' ? 'production' : 'development',
          ),
        } as any,
        clsMock as any,
      );

      prodFilter.catch(
        new Error('Sensitive DB error'),
        mockArgumentsHost(mockResponse),
      );

      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({
          detail: 'An unexpected error occurred.',
        }),
      );
    });
  });
});
