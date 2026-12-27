import { IdentityType } from '@prisma/client';

export const LIKE_SENT_EVENT = 'like.sent';

export class LikeSentEvent {
  constructor(
    public readonly userId: string,
    public readonly targetMaskedValue: string,
    public readonly targetLabel: string | null = null,
    public readonly intent: string = 'ROMANTIC',
    public readonly expiresAt: Date | null = null,
    public readonly targetIdentityId?: string,
    public readonly likeId?: string,
    public readonly isMatched: boolean = false,
    public readonly notifyRecipientAnonymously: boolean = true,
    public readonly senderMaskedHint: string | null = null,
    public readonly senderHintIdentityType: IdentityType | null = null,
  ) {}
}
