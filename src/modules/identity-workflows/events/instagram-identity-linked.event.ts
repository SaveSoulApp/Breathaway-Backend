export const INSTAGRAM_IDENTITY_LINKED_EVENT =
  'identity_workflows.instagram_linked';

/**
 * Domain event emitted when an Instagram account is successfully verified via DM OTP
 * and linked to a user account.
 */
export class InstagramIdentityLinkedEvent {
  constructor(
    public readonly userId: string,
    public readonly username: string,
  ) {}
}
