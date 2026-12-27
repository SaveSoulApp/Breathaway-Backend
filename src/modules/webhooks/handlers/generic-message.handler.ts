import { BaseHandler } from '@core/base';
import { LoggerService } from '@core/logger';
import { PubSubEvent, PubSubTopic } from '@modules/pubsub/enums';
import { PubSubPublisherService } from '@modules/pubsub/pubsub-publisher.service';
import { Injectable } from '@nestjs/common';
import { ParsedInstagramMessage } from '../interfaces/meta-webhook-result.interface';
import { WebhookMessageHandler } from './webhook-handler.interface';

/**
 * Catch-all Meta webhook message handler that forwards non-OTP Instagram DMs to
 * `PubSubTopic.META_WEBHOOKS` (`META_WEBHOOK_RECEIVED`) for downstream archival or processing.
 */
@Injectable()
export class GenericMessageHandler
  extends BaseHandler
  implements WebhookMessageHandler
{
  constructor(
    logger: LoggerService,
    private readonly pubsubPublisherService: PubSubPublisherService,
  ) {
    super(logger);
  }

  canHandle(message: ParsedInstagramMessage): boolean {
    this.logger.debug(
      `Checking if generic message event for message ${message.messageId}`,
    );
    return true; // Fallback handler handles everything that reaches it
  }

  async handle(message: ParsedInstagramMessage): Promise<void> {
    try {
      await this.pubsubPublisherService.publish(
        PubSubTopic.META_WEBHOOKS,
        PubSubEvent.META_WEBHOOK_RECEIVED,
        {
          messageId: message.messageId,
          text: message.text,
          senderId: message.senderId,
          recipientId: message.recipientId,
          timestamp: message.timestamp,
        },
      );
      this.logger.debug(
        `Published generic message event for message ${message.messageId}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to publish generic message event: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
