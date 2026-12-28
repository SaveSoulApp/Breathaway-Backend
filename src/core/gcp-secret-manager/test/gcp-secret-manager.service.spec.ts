import { SecretManagerServiceClient } from '@google-cloud/secret-manager';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { ClsService } from 'nestjs-cls';

import { LoggerService } from '@core/logger';

import { GcpSecretManagerService } from '../gcp-secret-manager.service';

const mockGetProjectId = jest.fn();
const mockAddSecretVersion = jest.fn();
const mockAccessSecretVersion = jest.fn();
const mockClose = jest.fn();

jest.mock('@google-cloud/secret-manager', () => {
  return {
    SecretManagerServiceClient: jest.fn().mockImplementation(() => {
      return {
        getProjectId: mockGetProjectId,
        addSecretVersion: mockAddSecretVersion,
        accessSecretVersion: mockAccessSecretVersion,
        close: mockClose,
      };
    }),
  };
});

describe('GcpSecretManagerService', () => {
  let service: GcpSecretManagerService;
  let mockLogger: {
    log: jest.Mock;
    error: jest.Mock;
    warn: jest.Mock;
    debug: jest.Mock;
    forContext: jest.Mock;
  };

  beforeEach(async () => {
    jest.clearAllMocks();

    mockLogger = {
      log: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn(),
      forContext: jest.fn().mockReturnThis(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: ClsService, useValue: { get: jest.fn() } },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        GcpSecretManagerService,
        { provide: LoggerService, useValue: mockLogger },
      ],
    }).compile();

    service = module.get<GcpSecretManagerService>(GcpSecretManagerService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('upsertSecret', () => {
    it('should successfully add a new secret version', async () => {
      mockGetProjectId.mockResolvedValue('test-project-123');
      mockAddSecretVersion.mockResolvedValue([{}]);

      await service.upsertSecret('test-secret', 'secret-val');

      expect(mockGetProjectId).toHaveBeenCalled();
      expect(mockAddSecretVersion).toHaveBeenCalledWith({
        parent: 'projects/test-project-123/secrets/test-secret',
        payload: {
          data: Buffer.from('secret-val', 'utf8'),
        },
      });
    });

    it('should throw an error if adding secret version fails', async () => {
      const error = new Error('GCP Error');
      mockGetProjectId.mockResolvedValue('test-project-123');
      mockAddSecretVersion.mockRejectedValue(error);

      await expect(
        service.upsertSecret('test-secret', 'secret-val'),
      ).rejects.toThrow(error);
    });
  });

  describe('getSecret', () => {
    it('should successfully retrieve the latest secret version payload', async () => {
      mockGetProjectId.mockResolvedValue('test-project-123');
      mockAccessSecretVersion.mockResolvedValue([
        {
          payload: {
            data: Buffer.from('my-secret-token', 'utf8'),
          },
        },
      ]);

      const result = await service.getSecret('access-token-instagram');

      expect(mockGetProjectId).toHaveBeenCalled();
      expect(mockAccessSecretVersion).toHaveBeenCalledWith({
        name: 'projects/test-project-123/secrets/access-token-instagram/versions/latest',
      });
      expect(result).toBe('my-secret-token');
    });

    it('should throw an error if secret payload is empty or missing', async () => {
      mockGetProjectId.mockResolvedValue('test-project-123');
      mockAccessSecretVersion.mockResolvedValue([
        {
          payload: {
            data: null,
          },
        },
      ]);

      await expect(service.getSecret('access-token-instagram')).rejects.toThrow(
        "Secret 'access-token-instagram' payload is empty or not readable",
      );
    });

    it('should throw an error if accessSecretVersion fails', async () => {
      const error = new Error('Permission denied');
      mockGetProjectId.mockResolvedValue('test-project-123');
      mockAccessSecretVersion.mockRejectedValue(error);

      await expect(service.getSecret('access-token-instagram')).rejects.toThrow(
        error,
      );
    });

    it('should use GCP_PROJECT_ID from ConfigService without calling client.getProjectId', async () => {
      const mockConfigService = {
        get: jest.fn().mockImplementation((key: string) => {
          if (key === 'GCP_PROJECT_ID') return 'config-project-id';
          return undefined;
        }),
      };

      const testModule = await Test.createTestingModule({
        providers: [
          { provide: ClsService, useValue: { get: jest.fn() } },
          { provide: EventEmitter2, useValue: { emit: jest.fn() } },
          { provide: ConfigService, useValue: mockConfigService },
          GcpSecretManagerService,
          { provide: LoggerService, useValue: mockLogger },
        ],
      }).compile();

      const svcWithConfig = testModule.get<GcpSecretManagerService>(
        GcpSecretManagerService,
      );

      mockAccessSecretVersion.mockResolvedValue([
        {
          payload: {
            data: Buffer.from('my-secret-token', 'utf8'),
          },
        },
      ]);

      const result = await svcWithConfig.getSecret('access-token-instagram');

      expect(result).toBe('my-secret-token');
      expect(mockConfigService.get).toHaveBeenCalledWith('GCP_PROJECT_ID');
      expect(mockGetProjectId).not.toHaveBeenCalled();
      expect(mockAccessSecretVersion).toHaveBeenCalledWith({
        name: 'projects/config-project-id/secrets/access-token-instagram/versions/latest',
      });
    });

    it('should cache projectId and invoke client.getProjectId only once across multiple operations', async () => {
      mockGetProjectId.mockResolvedValue('test-project-123');
      mockAccessSecretVersion.mockResolvedValue([
        {
          payload: {
            data: Buffer.from('token-1', 'utf8'),
          },
        },
      ]);
      mockAddSecretVersion.mockResolvedValue([{}]);

      await service.getSecret('secret-a');
      await service.getSecret('secret-b');
      await service.upsertSecret('secret-c', 'value-c');

      expect(mockGetProjectId).toHaveBeenCalledTimes(1);
    });

    it('should return cached secret within TTL without invoking accessSecretVersion again', async () => {
      mockGetProjectId.mockResolvedValue('test-project-123');
      mockAccessSecretVersion.mockResolvedValue([
        {
          payload: {
            data: Buffer.from('cached-secret-val', 'utf8'),
          },
        },
      ]);

      const first = await service.getSecret('cached-secret');
      const second = await service.getSecret('cached-secret');

      expect(first).toBe('cached-secret-val');
      expect(second).toBe('cached-secret-val');
      expect(mockAccessSecretVersion).toHaveBeenCalledTimes(1);
    });

    it('should deduplicate concurrent getSecret calls for the same secret (singleflight)', async () => {
      mockGetProjectId.mockResolvedValue('test-project-123');
      let resolveSecret!: (val: unknown) => void;
      mockAccessSecretVersion.mockReturnValueOnce(
        new Promise((res) => {
          resolveSecret = res;
        }),
      );

      const p1 = service.getSecret('concurrent-secret');
      const p2 = service.getSecret('concurrent-secret');

      resolveSecret([
        {
          payload: {
            data: Buffer.from('singleflight-val', 'utf8'),
          },
        },
      ]);

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toBe('singleflight-val');
      expect(r2).toBe('singleflight-val');
      expect(mockAccessSecretVersion).toHaveBeenCalledTimes(1);
    });

    it('should refresh cached secret after TTL expires', async () => {
      mockGetProjectId.mockResolvedValue('test-project-123');
      mockAccessSecretVersion
        .mockResolvedValueOnce([
          { payload: { data: Buffer.from('v1', 'utf8') } },
        ])
        .mockResolvedValueOnce([
          { payload: { data: Buffer.from('v2', 'utf8') } },
        ]);

      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
      expect(await service.getSecret('rotating-secret')).toBe('v1');

      nowSpy.mockReturnValue(1_061_000);
      expect(await service.getSecret('rotating-secret')).toBe('v2');
      expect(mockAccessSecretVersion).toHaveBeenCalledTimes(2);
      nowSpy.mockRestore();
    });

    it('should update cached secret when upsertSecret succeeds and bypass cache when requested', async () => {
      mockGetProjectId.mockResolvedValue('test-project-123');
      mockAccessSecretVersion
        .mockResolvedValueOnce([
          { payload: { data: Buffer.from('initial-val', 'utf8') } },
        ])
        .mockResolvedValueOnce([
          { payload: { data: Buffer.from('live-val', 'utf8') } },
        ]);
      mockAddSecretVersion.mockResolvedValue([{}]);

      expect(await service.getSecret('my-secret')).toBe('initial-val');

      await service.upsertSecret('my-secret', 'updated-val');
      expect(await service.getSecret('my-secret')).toBe('updated-val');
      expect(mockAccessSecretVersion).toHaveBeenCalledTimes(1);

      expect(await service.getSecret('my-secret', { bypassCache: true })).toBe(
        'live-val',
      );
      expect(mockAccessSecretVersion).toHaveBeenCalledTimes(2);
    });
  });

  describe('onModuleDestroy', () => {
    it('should not instantiate or close SecretManagerServiceClient if never used', async () => {
      await service.onModuleDestroy();
      expect(mockClose).not.toHaveBeenCalled();
    });

    it('should close SecretManagerServiceClient client connection once initialized', async () => {
      mockGetProjectId.mockResolvedValue('test-project-123');
      mockAccessSecretVersion.mockResolvedValue([
        { payload: { data: Buffer.from('val', 'utf8') } },
      ]);
      await service.getSecret('init-secret');

      await service.onModuleDestroy();
      expect(mockClose).toHaveBeenCalled();
    });
  });
});
