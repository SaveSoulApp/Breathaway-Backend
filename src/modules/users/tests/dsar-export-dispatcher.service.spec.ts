import { LazyModuleLoader } from '@nestjs/core';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { ClsService } from 'nestjs-cls';

import { LoggerService } from '@core/logger';
import { PubSubEvent } from '@modules/pubsub/enums';
import { PUBSUB_LISTENER_KEY } from '@modules/pubsub/pubsub.decorator';

import { DsarExportDispatcherService } from '../services/dsar-export-dispatcher.service';
import { DsarExportWorkerService } from '../services/dsar-export-worker.service';

describe('DsarExportDispatcherService', () => {
  let dispatcher: DsarExportDispatcherService;
  let lazyModuleLoader: { load: jest.Mock };
  let mockWorker: { handleDsarExportRequested: jest.Mock };

  beforeEach(async () => {
    mockWorker = {
      handleDsarExportRequested: jest.fn().mockResolvedValue(undefined),
    };

    const mockModuleRef = {
      get: jest.fn().mockReturnValue(mockWorker),
    };

    lazyModuleLoader = {
      load: jest.fn().mockResolvedValue(mockModuleRef),
    };

    const mockLoggerService = {
      forContext: jest.fn().mockReturnValue({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
        info: jest.fn(),
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DsarExportDispatcherService,
        { provide: LazyModuleLoader, useValue: lazyModuleLoader },
        { provide: LoggerService, useValue: mockLoggerService },
        { provide: ClsService, useValue: { get: jest.fn() } },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
      ],
    }).compile();

    dispatcher = module.get<DsarExportDispatcherService>(
      DsarExportDispatcherService,
    );
  });

  it('should register @PubSubListener(DSAR_EXPORT_REQUESTED)', () => {
    const eventType = Reflect.getMetadata(
      PUBSUB_LISTENER_KEY,
      DsarExportDispatcherService.prototype.handleDsarExportRequested,
    ) as string;
    expect(eventType).toBe(PubSubEvent.DSAR_EXPORT_REQUESTED);
  });

  it('should lazily load DsarExportWorkerModule once and delegate job execution', async () => {
    const payload = { exportId: 'exp-1', userId: 'user-1' };

    await dispatcher.handleDsarExportRequested(payload, 'msg-1');
    await dispatcher.handleDsarExportRequested(payload, 'msg-2');

    expect(lazyModuleLoader.load).toHaveBeenCalledTimes(1);
    expect(mockWorker.handleDsarExportRequested).toHaveBeenNthCalledWith(
      1,
      payload,
      'msg-1',
    );
    expect(mockWorker.handleDsarExportRequested).toHaveBeenNthCalledWith(
      2,
      payload,
      'msg-2',
    );
    expect(DsarExportWorkerService).toBeDefined();
  });
});
