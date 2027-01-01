import {
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  NotFoundException,
  Optional,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle, seconds } from '@nestjs/throttler';
import type { Request, Response } from 'express';

import { ApiStandardErrors, SkipClientIdentity } from '@common/decorators';
import { BaseController } from '@core/base';
import { LoggerService } from '@core/logger';

import { UnsubscribeResponseDto } from './dto';
import { PreferencesService } from './preferences.service';
import {
  renderUnsubscribeErrorHtml,
  renderUnsubscribeSuccessHtml,
} from './utils/unsubscribe-html.renderer';

/**
 * Public HTTP controller handling signed-token email unsubscribe requests
 * (CAN-SPAM, GDPR Art. 7, and RFC 8058 List-Unsubscribe one-click opt-out).
 *
 * Bypasses JWT authentication and client-identity header enforcement so web browsers
 * and mail transfer agents (Gmail, Yahoo, Apple Mail) can complete opt-out in a single request.
 */
@ApiTags('Preferences')
@SkipClientIdentity()
@ApiStandardErrors()
@Controller({
  path: 'preferences/unsubscribe',
  version: ['1'],
})
export class PreferencesUnsubscribeController extends BaseController {
  constructor(
    logger: LoggerService,
    private readonly preferencesService: PreferencesService,
    @Optional()
    private readonly configService?: ConfigService,
  ) {
    super(logger);
  }

  /**
   * Unsubscribes the token holder from email notifications when clicked in a browser
   * (`Accept: text/html` returns a confirmation page) or requested by an API client (`JSON`).
   */
  @Get()
  @Throttle({
    short: { limit: 5, ttl: seconds(1) },
    medium: { limit: 20, ttl: seconds(10) },
    long: { limit: 50, ttl: seconds(60) },
  })
  @ApiOperation({
    summary: 'One-click email unsubscribe via signed token (browser or API)',
  })
  @ApiQuery({
    name: 'token',
    required: true,
    type: String,
    description: 'Signed HMAC-SHA256 unsubscribe token',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'User unsubscribed from email notifications',
    type: UnsubscribeResponseDto,
  })
  async unsubscribeViaGet(
    @Query('token') token: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    await this.handleUnsubscribe(token, req, res, true);
  }

  /**
   * Handles RFC 8058 `List-Unsubscribe=One-Click` POST requests dispatched automatically
   * by mail providers (Gmail, Yahoo, etc.) as well as direct API POST requests.
   */
  @Post()
  @HttpCode(HttpStatus.OK)
  @Throttle({
    short: { limit: 5, ttl: seconds(1) },
    medium: { limit: 20, ttl: seconds(10) },
    long: { limit: 50, ttl: seconds(60) },
  })
  @ApiOperation({
    summary: 'One-click email unsubscribe via RFC 8058 POST',
  })
  @ApiQuery({
    name: 'token',
    required: true,
    type: String,
    description: 'Signed HMAC-SHA256 unsubscribe token',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'User unsubscribed from email notifications',
    type: UnsubscribeResponseDto,
  })
  async unsubscribeViaPost(
    @Query('token') token: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    await this.handleUnsubscribe(token, req, res, false);
  }

  private async handleUnsubscribe(
    token: string | undefined,
    req: Request,
    res: Response,
    allowHtmlResponse: boolean,
  ): Promise<void> {
    const wantsHtml = allowHtmlResponse && this.prefersHtml(req);
    const appUrl = this.configService?.get<string>('APP_URL');

    try {
      const result = await this.preferencesService.unsubscribeEmailByToken(
        token ?? '',
      );

      if (wantsHtml) {
        const html = renderUnsubscribeSuccessHtml({
          alreadyUnsubscribed: result.alreadyUnsubscribed,
          appUrl,
        });
        res.status(HttpStatus.OK).type('text/html; charset=utf-8').send(html);
        return;
      }

      res.status(HttpStatus.OK).json(result);
    } catch (error) {
      if (wantsHtml && error instanceof HttpException) {
        const status = error.getStatus();
        const message =
          error instanceof NotFoundException
            ? 'This account could not be found or has already been removed.'
            : 'This unsubscribe link is invalid or has expired. Please update your email preferences in the BreathAway app.';
        const html = renderUnsubscribeErrorHtml({ message, appUrl });
        res.status(status).type('text/html; charset=utf-8').send(html);
        return;
      }

      throw error;
    }
  }

  private prefersHtml(req: Request): boolean {
    const acceptHeader = req.headers?.accept;
    if (!acceptHeader || typeof acceptHeader !== 'string') {
      return false;
    }
    if (typeof req.accepts === 'function') {
      return req.accepts(['json', 'html']) === 'html';
    }
    return acceptHeader.includes('text/html');
  }
}
