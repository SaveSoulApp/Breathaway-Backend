import { IncomingMessage, ServerResponse } from 'http';
import { Socket } from 'net';
import { PassThrough } from 'stream';

import {
  MiddlewareConsumer,
  Module,
  NestModule,
  UnauthorizedException,
  VersioningType,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { ConsentChannel } from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import { configureMiddleware } from '@common/middlewares';
import { GlobalExceptionFilter } from '@core/exception-filters/global-exception.filter';
import { LoggerService } from '@core/logger';
import { configureSecurity } from 'src/config/security.config';

import { PreferencesUnsubscribeController } from '../preferences-unsubscribe.controller';
import { PreferencesService } from '../preferences.service';

@Module({
  controllers: [PreferencesUnsubscribeController],
  providers: [
    { provide: PreferencesService, useValue: {} },
    { provide: LoggerService, useValue: {} },
    { provide: ConfigService, useValue: {} },
    { provide: ClsService, useValue: {} },
    { provide: EventEmitter2, useValue: { emit: jest.fn() } },
  ],
})
class UnsubscribeTestModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    configureMiddleware(consumer);
  }
}

interface DispatchedResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  body: Record<string, unknown> | null;
}

function toChunkBuffer(chunk: unknown): Buffer | null {
  if (Buffer.isBuffer(chunk)) {
    return chunk;
  }
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk);
  }
  if (typeof chunk === 'string') {
    return Buffer.from(chunk, 'utf8');
  }
  return null;
}

/**
 * Dispatches an HTTP request directly through the Express pipeline in memory
 * without binding an ephemeral TCP port, exercising middleware, Helmet CSP,
 * NestJS routing, controller rendering, and GlobalExceptionFilter end-to-end.
 */
async function dispatchHttp(
  expressHandler: (req: IncomingMessage, res: ServerResponse) => void,
  options: {
    method: 'GET' | 'POST';
    url: string;
    headers?: Record<string, string>;
    rawBody?: string;
  },
): Promise<DispatchedResponse> {
  const socket = new PassThrough() as unknown as Socket;
  Object.assign(socket, {
    remoteAddress: '127.0.0.1',
    encrypted: false,
    destroy: jest.fn(),
  });

  const req = new IncomingMessage(socket);
  req.method = options.method;
  req.url = options.url;
  req.headers = Object.fromEntries(
    Object.entries(options.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  );

  if (options.rawBody !== undefined) {
    const bodyBuf = Buffer.from(options.rawBody, 'utf8');
    req.headers['content-length'] = String(bodyBuf.length);
    req.push(bodyBuf);
  }
  req.push(null);

  const res = new ServerResponse(req);
  const chunks: Buffer[] = [];
  const originalWrite = res.write.bind(res);
  const originalEnd = res.end.bind(res);

  res.write = ((
    chunk: unknown,
    encoding?: BufferEncoding | (() => void),
    cb?: () => void,
  ): boolean => {
    const buf = toChunkBuffer(chunk);
    if (buf) {
      chunks.push(buf);
    }
    return originalWrite(chunk as never, encoding as never, cb as never);
  }) as typeof res.write;

  return new Promise<DispatchedResponse>((resolve) => {
    res.end = ((
      chunk?: unknown,
      encoding?: BufferEncoding | (() => void),
      cb?: () => void,
    ): ServerResponse => {
      const buf = toChunkBuffer(chunk);
      if (buf) {
        chunks.push(buf);
      }
      const result = originalEnd(
        chunk as never,
        encoding as never,
        cb as never,
      );
      const text = Buffer.concat(chunks).toString('utf8');
      const rawHeaders = res.getHeaders();
      const headers: Record<string, string | string[] | undefined> = {};
      for (const [k, v] of Object.entries(rawHeaders)) {
        headers[k.toLowerCase()] =
          typeof v === 'number' ? String(v) : (v as string | string[]);
      }
      let body: Record<string, unknown> | null = null;
      try {
        body = JSON.parse(text) as Record<string, unknown>;
      } catch {
        body = null;
      }
      resolve({
        status: res.statusCode,
        headers,
        text,
        body,
      });
      return result;
    }) as typeof res.end;

    expressHandler(req, res);
  });
}

describe('PreferencesUnsubscribe HTTP integration', () => {
  let app: NestExpressApplication | undefined;
  let expressHandler: (req: IncomingMessage, res: ServerResponse) => void;
  let preferencesService: { unsubscribeEmailByToken: jest.Mock };
  let loggerContextMock: {
    log: jest.Mock;
    warn: jest.Mock;
    error: jest.Mock;
    debug: jest.Mock;
  };

  beforeAll(async () => {
    loggerContextMock = {
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    };
    const loggerServiceMock = {
      forContext: jest.fn().mockReturnValue(loggerContextMock),
    };
    preferencesService = {
      unsubscribeEmailByToken: jest.fn(),
    };

    const configServiceMock = {
      get: jest.fn((key: string, defaultValue?: unknown) => {
        if (key === 'APP_URL') return 'https://breathaway.app/app';
        if (key === 'TRUST_PROXY_HOPS') return 1;
        if (key === 'NODE_ENV') return 'test';
        return defaultValue;
      }),
    };

    const clsServiceMock = {
      isActive: jest.fn().mockReturnValue(false),
      get: jest.fn(),
    };

    const moduleRef = await Test.createTestingModule({
      imports: [UnsubscribeTestModule],
    })
      .overrideProvider(PreferencesService)
      .useValue(preferencesService)
      .overrideProvider(LoggerService)
      .useValue(loggerServiceMock)
      .overrideProvider(ConfigService)
      .useValue(configServiceMock)
      .overrideProvider(ClsService)
      .useValue(clsServiceMock)
      .compile();

    app = moduleRef.createNestApplication<NestExpressApplication>();
    app.setGlobalPrefix('api');
    app.enableVersioning({
      type: VersioningType.URI,
      defaultVersion: '1',
    });

    const configService = app.get(ConfigService);
    const loggerService = app.get(LoggerService);
    const clsService = app.get(ClsService);

    configureSecurity(app, configService);
    app.useGlobalFilters(
      new GlobalExceptionFilter(loggerService, configService, clsService),
    );

    await app.init();
    expressHandler = app.getHttpAdapter().getInstance() as (
      req: IncomingMessage,
      res: ServerResponse,
    ) => void;
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('serves responsive HTML with route-scoped CSP without requiring x-request-id or x-timezone', async () => {
    preferencesService.unsubscribeEmailByToken.mockResolvedValue({
      unsubscribed: true,
      channel: ConsentChannel.EMAIL,
      emailEnabled: false,
      alreadyUnsubscribed: false,
      message: 'You have been unsubscribed from BreathAway emails.',
    });

    const res = await dispatchHttp(expressHandler, {
      method: 'GET',
      url: '/api/v1/preferences/unsubscribe?token=signed.token',
      headers: { Accept: 'text/html,application/xhtml+xml' },
    });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.headers['content-security-policy']).toContain(
      "default-src 'none'",
    );
    expect(res.headers['content-security-policy']).toContain(
      "style-src 'unsafe-inline'",
    );
    expect(res.headers['content-security-policy']).toContain(
      "script-src 'none'",
    );
    expect(res.headers['content-security-policy']).toContain(
      "frame-ancestors 'none'",
    );
    expect(res.text).toContain('<meta name="viewport"');
    expect(res.text).toContain('@media only screen and (max-width: 480px)');
    expect(res.text).toContain('You Are Unsubscribed');
    expect(res.text).not.toContain('signed.token');
  });

  it('renders 401 HTML page on invalid token for browser requests', async () => {
    preferencesService.unsubscribeEmailByToken.mockRejectedValue(
      new UnauthorizedException('Invalid or expired unsubscribe token'),
    );

    const res = await dispatchHttp(expressHandler, {
      method: 'GET',
      url: '/api/v1/preferences/unsubscribe?token=bad.secret.token',
      headers: { Accept: 'text/html' },
    });

    expect(res.status).toBe(401);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.headers['content-security-policy']).toContain(
      "script-src 'none'",
    );
    expect(res.text).toContain('Unable to Process Request');
    expect(res.text).not.toContain('bad.secret.token');
  });

  it('redacts query token from GlobalExceptionFilter logs and RFC 7807 instance on JSON errors', async () => {
    const rawToken = 'sensitive.unsubscribe.token.value';
    preferencesService.unsubscribeEmailByToken.mockRejectedValue(
      new UnauthorizedException('Invalid or expired unsubscribe token'),
    );

    const res = await dispatchHttp(expressHandler, {
      method: 'GET',
      url: `/api/v1/preferences/unsubscribe?token=${rawToken}`,
      headers: { Accept: 'application/json' },
    });

    expect(res.status).toBe(401);
    expect(res.body?.instance).toContain('token=[REDACTED]');
    expect(res.body?.instance).not.toContain(rawToken);

    const loggedCalls = [
      ...loggerContextMock.warn.mock.calls,
      ...loggerContextMock.error.mock.calls,
      ...loggerContextMock.log.mock.calls,
    ];
    expect(JSON.stringify(loggedCalls)).not.toContain(rawToken);
  });

  it('handles RFC 8058 POST one-click unsubscribe without x-request-id or x-timezone', async () => {
    preferencesService.unsubscribeEmailByToken.mockResolvedValue({
      unsubscribed: true,
      channel: ConsentChannel.EMAIL,
      emailEnabled: false,
      alreadyUnsubscribed: false,
      message: 'You have been unsubscribed from BreathAway emails.',
    });

    const res = await dispatchHttp(expressHandler, {
      method: 'POST',
      url: '/api/v1/preferences/unsubscribe?token=rfc8058.token',
      headers: {
        Accept: 'text/html',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      rawBody: 'List-Unsubscribe=One-Click',
    });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.body).toMatchObject({
      unsubscribed: true,
      channel: ConsentChannel.EMAIL,
      emailEnabled: false,
    });
  });
});
