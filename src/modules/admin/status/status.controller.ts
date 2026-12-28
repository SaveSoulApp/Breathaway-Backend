import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';

import { ApiStandardErrors, RequireAdminTotp } from '@common/decorators';
import { SkipClientIdentity } from '@common/decorators/skip-client-identity.decorator';
import { SerializeExpose } from '@common/interceptors';
import { BaseController } from '@core/base';
import { LoggerService } from '@core/logger';
import { AdminOidcAuthGuard } from '@modules/admin/guards/admin-oidc-auth.guard';
import { EmailType } from '@modules/notifications/enums/email-type.enum';
import { NotificationType } from '@modules/notifications/enums/notification-type.enum';

import {
  STATUS_TEMPLATE_DISCOVERY_THROTTLE,
  STATUS_VERIFY_THROTTLE,
} from './constants';
import {
  EmailTemplateMetadataResponseDto,
  VerifyEmailStatusRequestDto,
  VerifyEmailStatusResponseDto,
  VerifyWhatsAppStatusRequestDto,
  VerifyWhatsAppStatusResponseDto,
  WhatsAppTemplateMetadataResponseDto,
} from './dto';
import { StatusService } from './status.service';

/**
 * Administrative service verification endpoints under `/api/v1/admin/status`.
 *
 * Allows GCP administrators to discover supported WhatsApp and Email template
 * placeholders and dispatch live test messages using Secret Manager credentials.
 * Secured with Google OIDC Bearer Auth (`AdminOidcAuthGuard`) and `@SkipClientIdentity()`.
 */
@ApiTags('Admin - Status')
@SkipClientIdentity()
@ApiStandardErrors()
@Throttle(STATUS_TEMPLATE_DISCOVERY_THROTTLE)
@Controller({
  path: 'admin/status',
  version: ['1'],
})
@UseGuards(AdminOidcAuthGuard)
@ApiBearerAuth('gcp-oidc')
export class StatusController extends BaseController {
  constructor(
    logger: LoggerService,
    private readonly statusService: StatusService,
  ) {
    super(logger);
  }

  /**
   * Lists all supported WhatsApp templates and their placeholder definitions.
   */
  @Get('whatsapp/templates')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'List supported WhatsApp templates and placeholders',
    description:
      'Returns all WhatsApp templates registered in WHATSAPP_TEMPLATE_MAP along with required and optional placeholder schemas.',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Supported WhatsApp templates retrieved successfully.',
    type: [WhatsAppTemplateMetadataResponseDto],
  })
  @SerializeExpose(WhatsAppTemplateMetadataResponseDto)
  listWhatsAppTemplates(): WhatsAppTemplateMetadataResponseDto[] {
    return this.statusService.listWhatsAppTemplates();
  }

  /**
   * Returns placeholder metadata for a specific registered WhatsApp template ID.
   */
  @Get('whatsapp/templates/:templateId')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Get placeholders for a WhatsApp template ID',
    description:
      'Returns the placeholder schema and template metadata for the specified WhatsApp templateId.',
  })
  @ApiParam({
    name: 'templateId',
    enum: NotificationType,
    description: 'Registered WhatsApp template identifier',
    example: NotificationType.LIKE_RECEIVED_WITH_HINT,
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'WhatsApp template metadata retrieved successfully.',
    type: WhatsAppTemplateMetadataResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Template ID is not registered for WhatsApp.',
  })
  @SerializeExpose(WhatsAppTemplateMetadataResponseDto)
  getWhatsAppTemplate(
    @Param('templateId') templateId: NotificationType,
  ): WhatsAppTemplateMetadataResponseDto {
    return this.statusService.getWhatsAppTemplate(templateId);
  }

  /**
   * Sends a live WhatsApp verification message using Secret Manager credentials.
   */
  @Post('whatsapp/verify')
  @RequireAdminTotp('action')
  @HttpCode(HttpStatus.OK)
  @Throttle(STATUS_VERIFY_THROTTLE)
  @ApiOperation({
    summary: 'Verify WhatsApp delivery with a live template send',
    description:
      'Validates phone number and template placeholders, resolves live Secret Manager credentials, dispatches a WhatsApp template message, and returns provider diagnostics.',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'WhatsApp verification check executed.',
    type: VerifyWhatsAppStatusResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.BAD_REQUEST,
    description: 'Invalid phone number or placeholder payload.',
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Template ID is not registered for WhatsApp.',
  })
  @SerializeExpose(VerifyWhatsAppStatusResponseDto)
  verifyWhatsApp(
    @Body() dto: VerifyWhatsAppStatusRequestDto,
  ): Promise<VerifyWhatsAppStatusResponseDto> {
    return this.statusService.verifyWhatsApp(dto);
  }

  /**
   * Lists all supported Email templates and their placeholder definitions.
   */
  @Get('email/templates')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'List supported Email templates and placeholders',
    description:
      'Returns all Email templates registered in EMAIL_TEMPLATE_MAP along with required and optional placeholder schemas.',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Supported Email templates retrieved successfully.',
    type: [EmailTemplateMetadataResponseDto],
  })
  @SerializeExpose(EmailTemplateMetadataResponseDto)
  listEmailTemplates(): EmailTemplateMetadataResponseDto[] {
    return this.statusService.listEmailTemplates();
  }

  /**
   * Returns placeholder metadata for a specific registered Email template ID.
   */
  @Get('email/templates/:templateId')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Get placeholders for an Email template ID',
    description:
      'Returns the placeholder schema and template metadata for the specified Email templateId.',
  })
  @ApiParam({
    name: 'templateId',
    enum: EmailType,
    description: 'Registered Email template identifier',
    example: EmailType.WELCOME,
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Email template metadata retrieved successfully.',
    type: EmailTemplateMetadataResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Template ID is not registered for Email.',
  })
  @SerializeExpose(EmailTemplateMetadataResponseDto)
  getEmailTemplate(
    @Param('templateId') templateId: EmailType,
  ): EmailTemplateMetadataResponseDto {
    return this.statusService.getEmailTemplate(templateId);
  }

  /**
   * Sends a live Email verification message using Secret Manager / env credentials.
   */
  @Post('email/verify')
  @RequireAdminTotp('action')
  @HttpCode(HttpStatus.OK)
  @Throttle(STATUS_VERIFY_THROTTLE)
  @ApiOperation({
    summary: 'Verify Email delivery with a live template send',
    description:
      'Validates recipient email and template placeholders, resolves live provider credentials, renders and sends the email (via failover chain or targeted provider), and returns per-provider diagnostics.',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Email verification check executed.',
    type: VerifyEmailStatusResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.BAD_REQUEST,
    description: 'Invalid email address, provider, or placeholder payload.',
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Template ID is not registered for Email.',
  })
  @SerializeExpose(VerifyEmailStatusResponseDto)
  verifyEmail(
    @Body() dto: VerifyEmailStatusRequestDto,
  ): Promise<VerifyEmailStatusResponseDto> {
    return this.statusService.verifyEmail(dto);
  }
}
