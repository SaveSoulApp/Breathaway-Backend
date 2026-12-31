import { DomainException } from '@shared/domain/exceptions/domain.exception';

export class InvalidModerationActionException extends DomainException {
  constructor(message = 'Invalid moderation action or status transition') {
    super(message);
  }
}
