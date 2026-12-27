export const INSTAGRAM_VERIFICATION_FAILED_EVENT =
  'identity_workflows.instagram_verification_failed';

export type InstagramVerificationFailureReason =
  | 'HANDLE_MISMATCH'
  | 'ALREADY_CLAIMED';

/**
 * Domain event emitted when an Instagram DM OTP verification flow fails due to
 * a handle mismatch against the pending intent or an identity already claimed by
 * another account.
 */
export class InstagramVerificationFailedEvent {
  constructor(
    public readonly userId: string,
    public readonly username: string,
    public readonly reason: InstagramVerificationFailureReason,
    public readonly expectedHandle?: string,
  ) {}
}
