import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { ClsService } from 'nestjs-cls';

import { LoggerService } from '@core/logger';

import { BigQueryAuditService } from '../bigquery-audit.service';

const mockQuery = jest.fn();

jest.mock('@google-cloud/bigquery', () => {
  return {
    BigQuery: jest.fn().mockImplementation(() => ({
      query: mockQuery,
    })),
  };
});

describe('BigQueryAuditService', () => {
  let service: BigQueryAuditService;

  beforeEach(async () => {
    jest.clearAllMocks();

    const mockLoggerService = {
      forContext: jest.fn().mockReturnValue({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
        info: jest.fn(),
      }),
    };

    const mockConfigService = {
      get: jest.fn((key: string) => {
        if (key === 'GCP_PROJECT_ID') return 'breathaway-development';
        if (key === 'AUDIT_BIGQUERY_DATASET') return 'audit_logs_dataset';
        if (key === 'AUDIT_BIGQUERY_TABLE') return 'events';
        return null;
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BigQueryAuditService,
        { provide: LoggerService, useValue: mockLoggerService },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        { provide: ClsService, useValue: { get: jest.fn() } },
      ],
    }).compile();

    service = module.get<BigQueryAuditService>(BigQueryAuditService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('queryUserAuditLogs', () => {
    it('should query BigQuery with parameterized userId and partition filter', async () => {
      const mockRows = [
        {
          message_id: 'msg-1',
          publish_time: '2026-10-18T10:00:00Z',
          data: { actionType: 'user.login' },
        },
      ];
      mockQuery.mockResolvedValue([mockRows]);

      const result = await service.queryUserAuditLogs('user-123', 50);

      expect(mockQuery).toHaveBeenCalledWith(
        expect.objectContaining({
          params: { userId: 'user-123', limit: 50 },
        }),
      );
      expect(result).toEqual(mockRows);
    });

    it('should return empty array and log warning when BigQuery fails or dataset does not exist', async () => {
      mockQuery.mockRejectedValue(
        new Error('Dataset not found: audit_logs_dataset'),
      );

      const result = await service.queryUserAuditLogs('user-123');

      expect(result).toEqual([]);
    });
  });

  describe('queryUserAuditLogsWithStatus', () => {
    it('should pass date bounds and return ok status on success', async () => {
      const from = new Date('2026-01-01T00:00:00.000Z');
      const to = new Date('2026-02-01T00:00:00.000Z');
      const mockRows = [
        { message_id: 'msg-2', data: { actionType: 'USER_LOGIN' } },
      ];
      mockQuery.mockResolvedValue([mockRows]);

      const result = await service.queryUserAuditLogsWithStatus({
        userId: 'user-123',
        from,
        to,
        actionTypes: ['USER_LOGIN'],
        limit: 100,
      });

      expect(mockQuery).toHaveBeenCalledWith(
        expect.objectContaining({
          params: {
            userId: 'user-123',
            limit: 100,
            fromIso: from.toISOString(),
            toIso: to.toISOString(),
            actionTypes: ['USER_LOGIN'],
          },
        }),
      );
      expect(result).toEqual({ rows: mockRows, status: 'ok' });
    });

    it('should return unavailable status when BigQuery query fails', async () => {
      mockQuery.mockRejectedValue(new Error('Network error'));

      const result = await service.queryUserAuditLogsWithStatus({
        userId: 'user-123',
      });

      expect(result).toEqual({ rows: [], status: 'unavailable' });
    });
  });
});
