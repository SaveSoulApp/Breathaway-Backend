import { Injectable, Optional } from '@nestjs/common';
import {
  AuthCredentialType,
  IdentityType,
  LikeStatus,
  User,
} from '@prisma/client';

import { buildInitialConsentRecords } from '@common/utils/consent.utils';
import { DateUtil } from '@common/utils/date.utils';
import { serializeError } from '@common/utils/error.utils';
import { extractCountryCodeFromPhone } from '@common/utils/phone.utils';
import { BaseService } from '@core/base';
import { CryptoUtils } from '@core/crypto/crypto.utils';
import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { LOG_EVENT, LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { AuditActionType } from '@modules/audit/dto';
import { FirebaseService } from '@modules/firebase/firebase.service';
import {
  IDENTITY_ADDED_EVENT,
  IdentityAddedEvent,
} from '@modules/identities/events';
import { USER_DELETED_EVENT, UserDeletedEvent } from '@modules/profiles/events';
import { PubSubEvent, PubSubTopic } from '@modules/pubsub/enums';
import { PubSubPublisherService } from '@modules/pubsub/pubsub-publisher.service';
import { DomainException } from '@shared/domain/exceptions/domain.exception';

import {
  AccountAlreadyExistsException,
  AccountNotFoundException,
  AuthTypeMismatchException,
  CredentialAlreadyLinkedException,
  DeletedAccountReverificationException,
  RegistrationPendingException,
  SocialAccountAlreadyLinkedException,
  UnsupportedAuthMethodException,
  UnverifiedAccountException,
  UserNotFoundException,
} from './application/exceptions';
import {
  AddSecondaryAuthRequestDto,
  AuthSigninRequestDto,
  AuthSignupRequestDto,
  DeleteAccountRequestDto,
  DevLoginRequestDto,
  RefreshTokenRequestDto,
  SocialAuthRequestDto,
} from './dto';
import { USER_WELCOME_EVENT, UserWelcomeEvent } from './events';
import { AuthCredentialService } from './services/auth-credential.service';
import { AuthTokenService } from './services/auth-token.service';
import { JwtAuthCacheService } from './services/jwt-auth-cache.service';
import {
  AuthMethod,
  isEmailAuthMethod,
  isPhoneAuthMethod,
  sanitizeEmail,
} from './utils/auth-method.utils';

/**
 * Orchestrates the full authentication lifecycle — sign-up, sign-in, social auth,
 * and secondary credential linking — by coordinating Firebase token validation,
 * identity hashing via IdentityCryptoService, and JWT issuance via AuthTokenService.
 *
 * All credential values (phone numbers, emails) are normalized and hashed before
 * any persistence or lookup to ensure consistent canonical representations across
 * the Auth and Likes flows.
 */
@Injectable()
export class AuthService extends BaseService {
  constructor(
    logger: LoggerService,
    private readonly prisma: PrismaService,
    private readonly firebaseAdmin: FirebaseService,
    private readonly encryptionService: IdentityCryptoService,
    private readonly authCredentialService: AuthCredentialService,
    private readonly authTokenService: AuthTokenService,
    private readonly pubSubPublisher: PubSubPublisherService,
    @Optional()
    private readonly jwtAuthCacheService?: JwtAuthCacheService,
  ) {
    super(logger);
  }

  /**
   * Registers a new user account pending OTP verification.
   *
   * Validates the Firebase token, hashes the identifier for deduplication, and rejects
   * if a verified or pending-verification account already exists. Emits a USER_REGISTERED
   * audit event on success. The created account is unverified until OTP confirmation.
   *
   * @param dto - Firebase UID and ID token representing the sign-up credential.
   * @returns An object containing the new user's ID and a `pending_verification` status.
   * @throws {ConflictException} When a verified account already exists for this credential.
   * @throws {ConflictException} When the credential represents an unsupported auth method
   *   (only PHONE and EMAIL are accepted).
   * @throws {ConflictException} When registration is pending verification for the same credential.
   */
  async signup(dto: AuthSignupRequestDto, metadata?: Record<string, unknown>) {
    const ctx: Record<string, unknown> = { uid: dto.uid };
    this.logger.log('Signup started', { ...ctx, step: 'init' });

    const { authMethod } = await this.validateFirebaseToken(
      dto.uid,
      dto.uidToken,
    );
    this.ensurePhoneOrEmail(authMethod.method);

    const value = authMethod.identifier; // raw phone or email
    const identityType = isPhoneAuthMethod(authMethod.method)
      ? IdentityType.PHONE
      : IdentityType.EMAIL;

    Object.assign(ctx, { method: authMethod.method, identityType });
    this.logger.debug('Firebase token validated', {
      ...ctx,
      step: 'firebase_validation',
    });

    // Normalize before hashing so Auth and Likes flows produce the same hash
    const { publicValueHash } = await this.encryptionService.processPublicValue(
      value,
      identityType,
    );
    this.logger.debug('Credential hashed', { ...ctx, step: 'hash_credential' });

    // Check global uniqueness via AuthCredential — query active records only.
    // valueHash is part of @@unique([valueHash, deletedAt]), so we use findFirst
    // with deletedAt: null to find the live (non-soft-deleted) credential.
    const existingCred = await this.prisma.authCredential.findFirst({
      where: { valueHash: publicValueHash, deletedAt: null },
      select: {
        userId: true,
        identityId: true,
      },
    });

    if (existingCred) {
      // Check the linked Identity for verification status
      const existingIdentity = await this.prisma.identity.findUnique({
        where: { id: existingCred.identityId },
        select: { isVerified: true },
      });
      if (existingIdentity?.isVerified) {
        this.logger.warn('Signup failed: account already exists', {
          ...ctx,
          step: 'duplicate_check',
        });
        throw new AccountAlreadyExistsException();
      }
      // Unverified – resend OTP (handled by the controller / frontend)
      this.logger.warn('Signup failed: account pending verification', {
        ...ctx,
        step: 'duplicate_check',
      });
      throw new RegistrationPendingException();
    }
    this.logger.debug('Duplicate check passed', {
      ...ctx,
      step: 'duplicate_check',
    });

    const { user } = await this.authCredentialService.createUserWithCredential(
      value,
      authMethod.method,
      authMethod.isVerified,
      isPhoneAuthMethod(authMethod.method)
        ? extractCountryCodeFromPhone(value)
        : null,
      {
        acceptedTermsAndPolicies: dto.acceptedTermsAndPolicies,
        acceptedLegalDocs: dto.acceptedLegalDocs,
      },
    );
    this.logger.debug('User provisioned', {
      ...ctx,
      step: 'create_user',
      userId: user.id,
      isVerified: authMethod.isVerified,
    });

    // Record registration audit trail (verification OTP/challenge is handled externally via Firebase when pending)
    this.emitAuditLog({
      actionType: AuditActionType.USER_REGISTERED,
      userId: user.id,
      ...(typeof metadata?.ipAddress === 'string' && {
        ipAddress: metadata.ipAddress,
      }),
      metadata: { method: authMethod.method, ...(metadata && metadata) },
    });

    this.logger.event(LOG_EVENT.USER_REGISTERED, {
      ...ctx,
      userId: user.id,
    });

    if (authMethod.isVerified) {
      this.eventEmitter.emit(USER_WELCOME_EVENT, new UserWelcomeEvent(user.id));
    }

    return {
      userId: user.id,
      status: authMethod.isVerified ? 'verified' : 'pending_verification',
    };
  }

  /**
   * Authenticates an existing user and issues JWT access and refresh tokens.
   *
   * Looks up the credential by hashed identifier. If the stored identity is unverified
   * and the Firebase token is verified, auto-verifies the identity and publishes
   * `IDENTITY_CLAIMED` to Pub/Sub; otherwise rejects with `UnverifiedAccountException`.
   *
   * @param dto - Firebase UID and ID token representing the sign-in credential.
   * @returns The user's ID, signed JWT access token, refresh token, and refresh expiration.
   * @throws {AccountNotFoundException} When no account is registered for the provided credential.
   * @throws {UnverifiedAccountException} When neither the stored identity nor the Firebase token is verified.
   * @throws {UnsupportedAuthMethodException} When the credential represents an unsupported auth method.
   */
  async signin(dto: AuthSigninRequestDto, metadata?: Record<string, unknown>) {
    const ctx: Record<string, unknown> = { uid: dto.uid };
    this.logger.log('Signin started', { ...ctx, step: 'init' });

    const { authMethod } = await this.validateFirebaseToken(
      dto.uid,
      dto.uidToken,
    );
    this.ensurePhoneOrEmail(authMethod.method);

    const value = authMethod.identifier;
    const identityType = isPhoneAuthMethod(authMethod.method)
      ? IdentityType.PHONE
      : IdentityType.EMAIL;
    const { publicValueHash: valueHash } =
      await this.encryptionService.processPublicValue(value, identityType);

    Object.assign(ctx, { method: authMethod.method, identityType });
    this.logger.debug('Firebase token validated and credential hashed', {
      ...ctx,
      step: 'firebase_validation',
    });

    const credential = await this.prisma.authCredential.findFirst({
      where: { valueHash, deletedAt: null },
      select: {
        userId: true,
        identityId: true,
      },
    });

    if (!credential) {
      this.logger.warn('Signin failed: account not found', {
        ...ctx,
        step: 'credential_lookup',
      });
      throw new AccountNotFoundException();
    }

    const credIdentity = await this.prisma.identity.findUnique({
      where: { id: credential.identityId },
      select: { isVerified: true },
    });

    if (!credIdentity?.isVerified) {
      if (authMethod.isVerified) {
        // Auto-reconcile verification status when authenticated via a verified provider token
        await this.prisma.identity.update({
          where: { id: credential.identityId },
          data: {
            isVerified: true,
            verifiedAt: DateUtil.now(),
          },
        });
        this.logger.log('Auto-verified identity from verified provider token', {
          ...ctx,
          step: 'auto_verify_identity',
          identityId: credential.identityId,
          userId: credential.userId,
        });

        // Trigger match resolution for any pending likes targeting this newly verified identity
        this.pubSubPublisher
          .publish(
            PubSubTopic.IDENTITY_WORKFLOWS,
            PubSubEvent.IDENTITY_CLAIMED,
            {
              userId: credential.userId,
            },
          )
          .catch((err: unknown) => {
            this.logger.error(
              'Failed to publish IDENTITY_CLAIMED event on signin auto-verification',
              {
                ...ctx,
                step: 'pubsub_publish',
                userId: credential.userId,
                err: serializeError(err),
              },
            );
          });
      } else {
        // Resend OTP / magic link – frontend should show verification screen
        this.logger.warn('Signin failed: account unverified', {
          ...ctx,
          step: 'credential_lookup',
          userId: credential.userId,
        });
        throw new UnverifiedAccountException();
      }
    }
    this.logger.debug('Credential verified', {
      ...ctx,
      step: 'credential_lookup',
      userId: credential.userId,
    });

    // At this point the user exists and is verified.
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: credential.userId },
    });
    this.logger.debug('User record fetched', {
      ...ctx,
      step: 'fetch_user',
      userId: user.id,
    });

    this.logger.event(LOG_EVENT.USER_AUTHENTICATED, {
      ...ctx,
      userId: user.id,
    });
    return this.authTokenService.generateAuthResponse(user, {
      authMethod: authMethod.method,
      publicValueHash: CryptoUtils.toHex(valueHash),
      ...(metadata && metadata),
    });
  }

  /**
   * Performs a combined sign-in or sign-up flow for phone/email credentials.
   *
   * If the credential is new, creates an account (requiring mandatory legal consent),
   * emits `USER_REGISTERED`, and emits `USER_WELCOME_EVENT` when verified. If the
   * credential belongs to an existing unverified identity and the Firebase token is
   * verified, auto-verifies the identity and publishes `IDENTITY_CLAIMED`; otherwise
   * rejects with `UnverifiedAccountException`.
   *
   * @param dto - Firebase UID and ID token for the authenticating credential.
   * @returns Auth payload containing userId, access token, refresh token, refresh expiry, and `isNewUser`.
   * @throws {UnverifiedAccountException} When the existing account and Firebase token are both unverified.
   * @throws {UnsupportedAuthMethodException} When the credential represents an unsupported auth method.
   */
  async signInOrSignUp(
    dto: AuthSigninRequestDto,
    metadata?: Record<string, unknown>,
  ) {
    const ctx: Record<string, unknown> = { uid: dto.uid };
    this.logger.log('Sign-in or sign-up started', { ...ctx, step: 'init' });

    const { authMethod } = await this.validateFirebaseToken(
      dto.uid,
      dto.uidToken,
    );
    this.ensurePhoneOrEmail(authMethod.method);

    const value = authMethod.identifier;
    const identityType = isPhoneAuthMethod(authMethod.method)
      ? IdentityType.PHONE
      : IdentityType.EMAIL;
    const { publicValueHash: valueHash } =
      await this.encryptionService.processPublicValue(value, identityType);

    Object.assign(ctx, { method: authMethod.method, identityType });
    this.logger.debug('Firebase token validated and credential hashed', {
      ...ctx,
      step: 'firebase_validation',
    });

    const credential = await this.prisma.authCredential.findFirst({
      where: { valueHash, deletedAt: null },
      select: {
        userId: true,
        identityId: true,
      },
    });

    if (!credential) {
      const { user, normalizedHash } =
        await this.authCredentialService.createUserWithCredential(
          value,
          authMethod.method,
          true,
          isPhoneAuthMethod(authMethod.method)
            ? extractCountryCodeFromPhone(value)
            : null,
          {
            acceptedTermsAndPolicies: dto.acceptedTermsAndPolicies,
            acceptedLegalDocs: dto.acceptedLegalDocs,
          },
        );

      this.logger.debug('New user provisioned', {
        ...ctx,
        step: 'create_user',
        userId: user.id,
        isNewUser: true,
      });

      this.emitAuditLog({
        actionType: AuditActionType.USER_REGISTERED,
        userId: user.id,
        ...(typeof metadata?.ipAddress === 'string' && {
          ipAddress: metadata.ipAddress,
        }),
        metadata: {
          method: authMethod.method,
          isNewUser: true,
          ...(metadata && metadata),
        },
      });

      this.logger.event(LOG_EVENT.USER_REGISTERED, {
        ...ctx,
        userId: user.id,
        isNewUser: true,
      });

      this.eventEmitter.emit(USER_WELCOME_EVENT, new UserWelcomeEvent(user.id));

      return this.authTokenService.generateAuthResponse(user, {
        authMethod: authMethod.method,
        publicValueHash: CryptoUtils.toHex(normalizedHash),
        isNewUser: true,
        ...(metadata && metadata),
      });
    }

    // Existing credential — check verification status via linked Identity
    const credIdentity = await this.prisma.identity.findUnique({
      where: { id: credential.identityId },
      select: { isVerified: true },
    });

    if (!credIdentity?.isVerified) {
      if (authMethod.isVerified) {
        // Provider has cryptographically verified this credential (e.g. Google Sign-In, Firebase Email Link)
        await this.prisma.identity.update({
          where: { id: credential.identityId },
          data: {
            isVerified: true,
            verifiedAt: DateUtil.now(),
          },
        });
        this.logger.log('Auto-verified identity from verified provider token', {
          ...ctx,
          step: 'auto_verify_identity',
          identityId: credential.identityId,
          userId: credential.userId,
        });

        // Trigger match resolution for any pending likes targeting this newly verified identity
        this.pubSubPublisher
          .publish(
            PubSubTopic.IDENTITY_WORKFLOWS,
            PubSubEvent.IDENTITY_CLAIMED,
            {
              userId: credential.userId,
            },
          )
          .catch((err: unknown) => {
            this.logger.error(
              'Failed to publish IDENTITY_CLAIMED event on signInOrSignUp auto-verification',
              {
                ...ctx,
                step: 'pubsub_publish',
                userId: credential.userId,
                err: serializeError(err),
              },
            );
          });
      } else {
        this.logger.warn('Sign-in-or-sign-up failed: account unverified', {
          ...ctx,
          step: 'credential_lookup',
          userId: credential.userId,
        });
        throw new UnverifiedAccountException();
      }
    }
    this.logger.debug('Existing credential verified', {
      ...ctx,
      step: 'credential_lookup',
      userId: credential.userId,
    });

    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: credential.userId },
    });

    this.logger.event(LOG_EVENT.USER_AUTHENTICATED, {
      ...ctx,
      userId: user.id,
      isNewUser: false,
    });
    return this.authTokenService.generateAuthResponse(user, {
      authMethod: authMethod.method,
      publicValueHash: CryptoUtils.toHex(valueHash),
      isNewUser: false,
      ...(metadata && metadata),
    });
  }

  /**
   * Authenticates or registers a user via a social media platform identity.
   *
   * Looks up the identity by hashed platform user ID. If found and owned, logs the user in.
   * If a ghost identity exists (userId=null, created from prior likes activity), claims it
   * and publishes an IDENTITY_CLAIMED Pub/Sub event for match resolution. No AuthCredential
   * is stored for social identities — the platformIdHash is the authoritative lookup key.
   *
   * @deprecated Direct invocation via HTTP is disabled at the controller boundary
   * (`POST /api/v1/auth/social` returns 410 Gone) to prevent unverified account takeover.
   * This implementation is preserved for future reactivation when server-side OAuth
   * access token verification is implemented.
   *
   * @param dto - Social platform type, platform user ID, and public handle.
   * @returns The user's ID, signed JWT access token, and an `isNewUser` boolean.
   * @throws {ConflictException} When the platform account is already linked to another active user.
   * @throws {ConflictException} When the account has been deleted and requires re-verification.
   */
  async socialAuth(dto: SocialAuthRequestDto) {
    const { type, platformUserId, handle } = dto;
    const ctx: Record<string, unknown> = { type };
    this.logger.log('Social auth started', { ...ctx, step: 'init' });

    // Normalize and hash via the same helpers used everywhere else so that
    // platformIdHash and publicValueHash are always canonical values.
    const platformIdData =
      await this.encryptionService.processPlatformId(platformUserId);

    const platformIdHex = CryptoUtils.toHex(platformIdData.platformIdHash);
    Object.assign(ctx, { platformIdHash: platformIdHex });
    this.logger.debug('Platform ID hashed', {
      ...ctx,
      step: 'platform_id_hash',
    });

    const identity = await this.prisma.identity.findFirst({
      where: { type, platformIdHash: platformIdData.platformIdHash },
      select: { id: true, userId: true, isVerified: true },
    });

    if (identity) {
      if (identity.userId === null) {
        this.logger.warn(
          'Social auth failed: deleted account requires reverification',
          {
            ...ctx,
            step: 'identity_lookup',
            identityId: identity.id,
          },
        );
        throw new DeletedAccountReverificationException();
      }
      // User exists and is verified – log them in
      this.logger.debug('Existing social user found', {
        ...ctx,
        step: 'identity_lookup',
        identityId: identity.id,
        userId: identity.userId,
      });
      const user = await this.prisma.user.findUniqueOrThrow({
        where: { id: identity.userId },
      });
      this.logger.event(LOG_EVENT.USER_AUTHENTICATED, {
        ...ctx,
        userId: user.id,
        isNewUser: false,
      });
      return this.authTokenService.generateAuthResponse(user, {
        authMethod: type,
        platformIdHash: platformIdHex,
        isNewUser: false,
      });
    }

    this.logger.debug(
      'No existing identity — proceeding with new social registration',
      {
        ...ctx,
        step: 'identity_lookup',
      },
    );

    // processPublicValue normalizes handle (strips leading '@', lowercases) and
    // encryptPublicValue before hashing – consistent with the likes flow.
    const publicValueData = await this.encryptionService.processPublicValue(
      handle,
      type as IdentityType,
    );
    this.logger.debug('Public value hashed', {
      ...ctx,
      step: 'public_value_hash',
    });

    let user: User;
    try {
      user = await this.prisma.$transaction(async (tx) => {
        const ipAddress = this.cls?.get<string | undefined>('ipAddress');
        const userAgent = this.cls?.get<string | undefined>('userAgent');

        // New social identity
        const newUser = await tx.user.create({
          data: {
            notificationPreference: {
              create: {},
            },
            consentLedger: {
              create: buildInitialConsentRecords({ ipAddress, userAgent }),
            },
          },
        });

        const ghostIdentity = await tx.identity.findUnique({
          where: {
            type_publicValueHash: {
              type,
              publicValueHash: publicValueData.publicValueHash,
            },
          },
        });

        if (ghostIdentity) {
          if (ghostIdentity.userId !== null) {
            this.logger.warn(
              'Social auth failed: handle already linked to another user',
              {
                ...ctx,
                step: 'create_social_user',
                existingUserId: ghostIdentity.userId,
              },
            );
            throw new SocialAccountAlreadyLinkedException();
          }

          await tx.identity.update({
            where: { id: ghostIdentity.id },
            data: {
              userId: newUser.id,
              isVerified: true,
              verifiedAt: DateUtil.now(),
              ...publicValueData,
              ...platformIdData,
            },
          });
          this.logger.debug('Ghost identity claimed', {
            ...ctx,
            step: 'create_social_user',
            identityId: ghostIdentity.id,
            userId: newUser.id,
          });
        } else {
          const newIdentity = await tx.identity.create({
            data: {
              type,
              ...publicValueData,
              ...platformIdData,
              userId: newUser.id,
              isVerified: true, // social accounts are pre‑verified
              verifiedAt: DateUtil.now(),
            },
          });
          this.logger.debug('New social identity created', {
            ...ctx,
            step: 'create_social_user',
            identityId: newIdentity.id,
            userId: newUser.id,
          });
        }

        return newUser;
      });
    } catch (err) {
      // Domain exceptions (e.g. SocialAccountAlreadyLinkedException) already have a
      // warn log at the throw site — only log at error for unexpected infra failures.
      if (err instanceof DomainException) throw err;
      this.logger.error('Social auth transaction failed', {
        ...ctx,
        step: 'create_social_user',
        err: serializeError(err),
      });
      throw err;
    }

    // A ghost identity was claimed — trigger match resolution so any pending
    // likes that targeted this social handle are evaluated now that the
    // identity has an owner.
    this.pubSubPublisher
      .publish(PubSubTopic.IDENTITY_WORKFLOWS, PubSubEvent.IDENTITY_CLAIMED, {
        userId: user.id,
      })
      .catch((err: unknown) => {
        this.logger.error('Failed to publish IDENTITY_CLAIMED event', {
          ...ctx,
          step: 'pubsub_publish',
          userId: user.id,
          err: serializeError(err),
        });
      });
    this.logger.debug('IDENTITY_CLAIMED event dispatched', {
      ...ctx,
      step: 'pubsub_publish',
      userId: user.id,
    });

    // No AuthCredential for social types.
    this.emitAuditLog({
      actionType: AuditActionType.USER_REGISTERED,
      userId: user.id,
      metadata: { method: type },
    });

    this.logger.event(LOG_EVENT.USER_REGISTERED, {
      ...ctx,
      userId: user.id,
      isNewUser: true,
    });
    return this.authTokenService.generateAuthResponse(user, {
      authMethod: type,
      platformIdHash: platformIdHex,
      isNewUser: true,
    });
  }

  /**
   * Links a verified secondary phone or email credential to an existing user account.
   *
   * Validates that the Firebase token matches `authType` and is already verified, enforces
   * global uniqueness of the credential, and persists a verified Identity (`isVerified: true`)
   * plus AuthCredential within a transaction (claiming any matching ghost identity).
   *
   * @param userId   - ULID of the currently authenticated user.
   * @param dto      - Firebase UID and ID token representing the new secondary credential.
   * @param authType - Expected authentication method: must be PHONE or EMAIL.
   * @returns Auth payload with `userId`, access token, refresh token, and refresh expiration.
   * @throws {AuthTypeMismatchException} When the Firebase token's method does not match `authType`.
   * @throws {UnverifiedAccountException} When the Firebase token is not yet verified.
   * @throws {CredentialAlreadyLinkedException} When the user already has a verified credential of `authType`.
   * @throws {SocialAccountAlreadyLinkedException} When the credential is already linked to another user.
   * @throws {UserNotFoundException} When the authenticated user record cannot be found.
   */
  async addSecondaryAuth(
    userId: string,
    dto: AddSecondaryAuthRequestDto,
    authType: AuthMethod.PHONE | AuthMethod.EMAIL,
    metadata?: Record<string, unknown>,
  ) {
    const ctx: Record<string, unknown> = { userId, authType };
    this.logger.log('Add secondary auth started', { ...ctx, step: 'init' });

    // 1. Validate Firebase token and get identifier
    const { authMethod } = await this.validateFirebaseToken(
      dto.uid,
      dto.uidToken,
    );
    this.ensurePhoneOrEmail(authMethod.method);
    this.logger.debug('Firebase token validated', {
      ...ctx,
      step: 'firebase_validation',
      method: authMethod.method,
    });

    if (
      (authType === AuthMethod.PHONE &&
        !isPhoneAuthMethod(authMethod.method)) ||
      (authType === AuthMethod.EMAIL && !isEmailAuthMethod(authMethod.method))
    ) {
      this.logger.warn('Add secondary auth failed: auth type mismatch', {
        ...ctx,
        step: 'type_check',
        method: authMethod.method,
      });
      throw new AuthTypeMismatchException();
    }
    this.logger.debug('Auth type check passed', { ...ctx, step: 'type_check' });

    if (!authMethod.isVerified) {
      this.logger.warn('Add secondary auth failed: credential unverified', {
        ...ctx,
        step: 'verification_check',
        method: authMethod.method,
      });
      throw new UnverifiedAccountException(
        'Credential must be verified with the authentication provider before linking',
      );
    }
    this.logger.debug('Verification check passed', {
      ...ctx,
      step: 'verification_check',
    });

    const value = authMethod.identifier;
    const identityType = isPhoneAuthMethod(authMethod.method)
      ? IdentityType.PHONE
      : IdentityType.EMAIL;
    const credentialType = this.authCredentialService.toCredentialType(
      authMethod.method,
    );

    // Normalize before hashing – must match what processPublicValue produces
    const publicValueData = await this.encryptionService.processPublicValue(
      value,
      identityType,
    );
    this.logger.debug('Credential hashed', {
      ...ctx,
      step: 'hash_credential',
      identityType,
    });

    // 2. Check if current user already has an active credential of this type
    const existingUserCred = await this.prisma.authCredential.findFirst({
      where: {
        userId,
        type: credentialType,
        deletedAt: null,
      },
    });
    if (existingUserCred) {
      this.logger.warn(
        'Add secondary auth failed: user already has an active credential of this type',
        {
          ...ctx,
          step: 'user_credential_check',
          credentialType,
        },
      );
      throw new CredentialAlreadyLinkedException(
        CryptoUtils.equals(
          existingUserCred.valueHash,
          publicValueData.publicValueHash,
        )
          ? 'This credential is already linked to your account'
          : 'A credential of this type is already linked to this account',
      );
    }
    this.logger.debug('User credential check passed', {
      ...ctx,
      step: 'user_credential_check',
    });

    // 3. Check global uniqueness — active credentials only
    const existingCred = await this.prisma.authCredential.findFirst({
      where: { valueHash: publicValueData.publicValueHash, deletedAt: null },
    });
    if (existingCred) {
      this.logger.warn('Add secondary auth failed: credential already in use', {
        ...ctx,
        step: 'uniqueness_check',
      });
      throw new AccountAlreadyExistsException();
    }
    this.logger.debug('Uniqueness check passed', {
      ...ctx,
      step: 'uniqueness_check',
    });

    // 4. Verify user exists
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
    });
    if (!user) {
      this.logger.warn('Add secondary auth failed: user not found', {
        ...ctx,
        step: 'user_lookup',
      });
      throw new UserNotFoundException();
    }
    this.logger.debug('User found', { ...ctx, step: 'user_lookup' });

    // 5. Encrypt and create Identity + AuthCredential atomically
    let claimedGhostIdentity = false;
    try {
      await this.prisma.$transaction(async (tx) => {
        const existingIdentity = await tx.identity.findUnique({
          where: {
            type_publicValueHash: {
              type: identityType,
              publicValueHash: publicValueData.publicValueHash,
            },
          },
        });

        let identityId: string;

        if (existingIdentity) {
          if (existingIdentity.userId !== null) {
            this.logger.warn(
              'Add secondary auth failed: identity already linked to another user',
              {
                ...ctx,
                step: 'link_credential',
                existingUserId: existingIdentity.userId,
              },
            );
            throw new SocialAccountAlreadyLinkedException();
          }

          const updatedIdentity = await tx.identity.update({
            where: { id: existingIdentity.id },
            data: {
              userId: user.id,
              isVerified: true,
              verifiedAt: DateUtil.now(),
              ...publicValueData,
            },
          });
          identityId = updatedIdentity.id;
          claimedGhostIdentity = true;
          this.logger.debug('Ghost identity claimed for secondary auth', {
            ...ctx,
            step: 'link_credential',
            identityId,
          });
        } else {
          const newIdentity = await tx.identity.create({
            data: {
              type: identityType,
              ...publicValueData,
              userId: user.id,
              isVerified: true,
              verifiedAt: DateUtil.now(),
            },
          });
          identityId = newIdentity.id;
          this.logger.debug('New identity created for secondary auth', {
            ...ctx,
            step: 'link_credential',
            identityId,
          });
        }

        // Determine if this should be primary (if user has no primary credential yet, set true)
        const primaryCount = await tx.authCredential.count({
          where: { userId: user.id, isPrimary: true, deletedAt: null },
        });
        const isPrimary = primaryCount === 0;

        await tx.authCredential.create({
          data: {
            userId: user.id,
            type: credentialType,
            valueHash: publicValueData.publicValueHash,
            valueMasked: publicValueData.publicValueMasked ?? null,
            isPrimary,
            identityId: identityId,
          },
        });
        this.logger.debug('Auth credential linked', {
          ...ctx,
          step: 'link_credential',
          identityId,
          isPrimary,
        });
      });
    } catch (err) {
      // Domain exceptions (e.g. SocialAccountAlreadyLinkedException) already have a
      // warn log at the throw site — only log at error for unexpected infra failures.
      if (err instanceof DomainException) throw err;
      this.logger.error('Add secondary auth transaction failed', {
        ...ctx,
        step: 'link_credential',
        err: serializeError(err),
      });
      throw err;
    }

    if (claimedGhostIdentity) {
      this.pubSubPublisher
        .publish(PubSubTopic.IDENTITY_WORKFLOWS, PubSubEvent.IDENTITY_CLAIMED, {
          userId: user.id,
        })
        .catch((err: unknown) => {
          this.logger.error(
            'Failed to publish IDENTITY_CLAIMED event for secondary auth',
            {
              ...ctx,
              step: 'pubsub_publish',
              userId: user.id,
              err: serializeError(err),
            },
          );
        });
      this.logger.debug(
        'IDENTITY_CLAIMED event dispatched for secondary auth',
        {
          ...ctx,
          step: 'pubsub_publish',
          userId: user.id,
        },
      );
    }

    this.logger.event(LOG_EVENT.SECONDARY_AUTH_ADDED, {
      ...ctx,
    });

    this.eventEmitter.emit(
      IDENTITY_ADDED_EVENT,
      new IdentityAddedEvent(
        user.id,
        authType === AuthMethod.EMAIL ? 'Email' : 'Phone',
        publicValueData.publicValueMasked ?? '',
        true,
      ),
    );

    if (authType === AuthMethod.EMAIL) {
      const emailCount = await this.prisma.authCredential.count({
        where: {
          userId: user.id,
          type: AuthCredentialType.EMAIL,
          deletedAt: null,
        },
      });
      if (emailCount <= 1) {
        this.eventEmitter.emit(
          USER_WELCOME_EVENT,
          new UserWelcomeEvent(user.id),
        );
      }
    }

    return this.authTokenService.generateAuthResponse(user, {
      authMethod: authType,
      publicValueHash: CryptoUtils.toHex(publicValueData.publicValueHash),
      isSecondaryAuth: true,
      ...(metadata && metadata),
    });
  }

  /**
   * Authenticates a developer or test user without Firebase token validation.
   *
   * Normalizes the identifier (lowercases emails, strips non-digits from phone numbers)
   * before hashing for lookup. Only intended for use in non-production environments
   * protected by AdminOidcAuthGuard at the controller layer.
   *
   * @param dto - A pre-seeded email or phone number from the test database.
   * @returns Auth payload with `userId`, JWT access token, refresh token, and refresh expiration.
   * @throws {UserNotFoundException} When no credential matches the provided identifier.
   */
  async devLogin(dto: DevLoginRequestDto, metadata?: Record<string, unknown>) {
    const rawValue = dto.identifier.trim();
    const isEmail = rawValue.includes('@');
    const value = isEmail ? sanitizeEmail(rawValue) : rawValue;
    const identityType = isEmail ? IdentityType.EMAIL : IdentityType.PHONE;

    const ctx = { identityType };
    this.logger.debug('Dev login started', { ...ctx, step: 'init' });

    const { publicValueHash: valueHash } =
      await this.encryptionService.processPublicValue(value, identityType);
    this.logger.debug('Credential hashed', { ...ctx, step: 'hash_credential' });

    const credential = await this.prisma.authCredential.findFirst({
      where: { valueHash },
      include: { user: true },
    });

    if (!credential) {
      this.logger.warn('Dev login failed: credential not found', {
        ...ctx,
        step: 'credential_lookup',
      });
      throw new UserNotFoundException();
    }

    this.logger.debug('Dev login complete', {
      ...ctx,
      step: 'complete',
      userId: credential.user.id,
    });
    return this.authTokenService.generateAuthResponse(credential.user, {
      authMethod: 'DEV_LOGIN',
      publicValueHash: CryptoUtils.toHex(valueHash),
      ...(metadata && metadata),
    });
  }

  // ---------- Common Helpers ----------
  private async validateFirebaseToken(uid: string, uidToken: string) {
    const { authMethod, decodedToken } =
      await this.firebaseAdmin.validateFirebaseToken(uid, uidToken);
    return { authMethod, decodedToken };
  }

  private ensurePhoneOrEmail(method: AuthMethod) {
    if (!isPhoneAuthMethod(method) && !isEmailAuthMethod(method)) {
      this.logger.warn('Auth method unsupported', {
        method,
        step: 'method_validation',
      });
      throw new UnsupportedAuthMethodException();
    }
  }

  /**
   * Refreshes access and refresh tokens using Refresh Token Rotation (RTR).
   *
   * @param dto - Container for the refresh token string.
   * @param metadata - Optional request context metadata.
   * @returns Rotated token pair with updated expiration timestamps.
   */
  async refresh(
    dto: RefreshTokenRequestDto,
    metadata?: Record<string, unknown>,
  ) {
    return this.authTokenService.refreshToken(dto, metadata);
  }

  /**
   * Records a user logout event, terminates active refresh token sessions, revokes active cache status, and emits a USER_LOGOUT audit log.
   *
   * @param userId - ULID of the user signing out, extracted from the JWT by the controller.
   * @param refreshToken - Optional refresh token string to target specific session revocation.
   * @param accessJti - Optional JWT ID of the active access token making the signout request for targeted single-device revocation.
   * @returns A confirmation message object.
   */
  async signout(userId: string, refreshToken?: string, accessJti?: string) {
    this.logger.event(LOG_EVENT.USER_SIGNED_OUT, { userId });
    await this.authTokenService.revokeSession(userId, refreshToken);
    if (refreshToken && accessJti) {
      await this.jwtAuthCacheService?.revokeUser(userId, accessJti);
    } else {
      await this.jwtAuthCacheService?.revokeUser(userId);
    }
    this.emitAuditLog({
      actionType: AuditActionType.USER_LOGOUT,
      userId: userId,
    });
    return { message: 'Signout successful' };
  }

  /**
   * Permanently deletes a user's account and associated data ("Right to be Forgotten").
   *
   * Orchestrates the complete teardown pipeline:
   * 1. Validates user existence and retrieves linked identities and credentials.
   * 2. Decrypts primary phone/email and deletes the user record from Firebase Authentication.
   * 3. Executes an atomic Prisma transaction to:
   *    - Terminate active matches and mark counterpart likes as VOIDED.
   *    - Delete Match records to avoid FK restrict violations on Like.
   *    - Mark all outbound sent likes as DELETED.
   *    - Mark all inbound pending likes targeting this user's identities as VOIDED.
   *    - Backfill userPhoneHash on Transaction records and detach userId to null.
   *    - Backfill blockedPhoneHash on Block records where blockedUserId = userId and detach blockedUserId to null.
   *    - Detach user identities (userId = null, isVerified = false, deletedAt = now) so phone/email can be reclaimed cleanly on future re-registration.
   *    - Hard-delete the User record, cascading UserProfile, Device, AuthCredential, Notification, CreditLedger, UserSubscription, etc.
   * 4. Dispatches the USER_DELETED_EVENT to purge Supabase chat rooms and message history.
   * 5. Emits an ACCOUNT_DELETED audit log event and records a structured audit metric.
   *
   * @param userId - ULID of the authenticated user to delete.
   * @param dto - Container for confirmation phrase and optional deletion reason.
   * @throws {UserNotFoundException} When the user record cannot be found.
   */
  async deleteAccount(
    userId: string,
    dto: DeleteAccountRequestDto,
  ): Promise<void> {
    const sanitizedReason =
      dto.reason?.replace(/[\r\n\t]+/g, ' ').trim() || undefined;
    const ctx = { userId, ...(sanitizedReason && { reason: sanitizedReason }) };
    this.logger.log('Account deletion pipeline started', {
      ...ctx,
      step: 'init',
    });

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        identities: true,
        authCredentials: true,
      },
    });

    if (!user || user.deletedAt) {
      this.logger.warn(
        'Account deletion failed: user not found or already deleted',
        {
          ...ctx,
          step: 'user_lookup',
        },
      );
      throw new UserNotFoundException();
    }

    // Identify primary phone credential and identity
    const phoneCred = user.authCredentials.find(
      (c) => c.type === AuthCredentialType.PHONE && c.deletedAt === null,
    );
    const phoneIdentity = user.identities.find(
      (i) => i.type === IdentityType.PHONE && i.deletedAt === null,
    );

    // Identify primary email credential and identity if no phone
    const emailIdentity = user.identities.find(
      (i) => i.type === IdentityType.EMAIL && i.deletedAt === null,
    );

    // Step 1: Firebase Account Teardown
    try {
      const deletedFirebaseUids = new Set<string>();

      if (phoneIdentity) {
        const decryptedPhone =
          await this.encryptionService.decryptPublicValue(phoneIdentity);
        const firebaseUser =
          await this.firebaseAdmin.getUserByPhoneNumber(decryptedPhone);
        if (firebaseUser) {
          await this.firebaseAdmin.deleteUser(firebaseUser.uid);
          deletedFirebaseUids.add(firebaseUser.uid);
          this.logger.debug('Firebase user deleted by phone', {
            ...ctx,
            step: 'firebase_teardown',
            uid: firebaseUser.uid,
          });
        }
      }

      if (emailIdentity) {
        const decryptedEmail =
          await this.encryptionService.decryptPublicValue(emailIdentity);
        const firebaseUser =
          await this.firebaseAdmin.getUserByEmail(decryptedEmail);
        if (firebaseUser && !deletedFirebaseUids.has(firebaseUser.uid)) {
          await this.firebaseAdmin.deleteUser(firebaseUser.uid);
          deletedFirebaseUids.add(firebaseUser.uid);
          this.logger.debug('Firebase user deleted by email', {
            ...ctx,
            step: 'firebase_teardown',
            uid: firebaseUser.uid,
          });
        }
      }
    } catch (firebaseErr) {
      // Do not block database account deletion if Firebase deletion encounters an issue
      this.logger.warn(
        'Failed to delete user in Firebase Admin, continuing DB deletion',
        {
          ...ctx,
          step: 'firebase_teardown',
          err: serializeError(firebaseErr),
        },
      );
    }

    // Step 2: Atomic Database Deletion
    const now = DateUtil.now();
    const primaryPhoneHash = phoneCred?.valueHash ?? null;

    try {
      await this.prisma.$transaction(async (tx) => {
        // 1. Dissolve active matches and void counterpart likes
        const matches = await tx.match.findMany({
          where: {
            OR: [{ userOneId: userId }, { userTwoId: userId }],
          },
          select: {
            id: true,
            likeOneId: true,
            likeTwoId: true,
            userOneId: true,
            userTwoId: true,
          },
        });

        if (matches.length > 0) {
          const counterpartLikeIds = matches.map((m) =>
            m.userOneId === userId ? m.likeTwoId : m.likeOneId,
          );

          await tx.like.updateMany({
            where: { id: { in: counterpartLikeIds } },
            data: { status: LikeStatus.VOIDED },
          });

          // Delete Match rows first so foreign keys on Like are freed
          await tx.match.deleteMany({
            where: {
              id: { in: matches.map((m) => m.id) },
            },
          });
          this.logger.debug('Dissolved and deleted active matches', {
            ...ctx,
            step: 'delete_matches',
            count: matches.length,
          });
        }

        // 2. Void all outbound likes sent by this user
        await tx.like.updateMany({
          where: { senderUserId: userId },
          data: {
            status: LikeStatus.DELETED,
            deletedAt: now,
          },
        });
        this.logger.debug('Marked outbound likes as deleted', {
          ...ctx,
          step: 'delete_outbound_likes',
        });

        // 3. Void all inbound pending likes targeting this user's identities
        const userIdentityIds = user.identities.map((i) => i.id);
        if (userIdentityIds.length > 0) {
          await tx.like.updateMany({
            where: {
              targetIdentityId: { in: userIdentityIds },
              status: LikeStatus.PENDING,
            },
            data: {
              status: LikeStatus.VOIDED,
            },
          });
          this.logger.debug('Voided inbound pending likes', {
            ...ctx,
            step: 'void_inbound_likes',
          });
        }

        // 4. Update transactions: stamp userPhoneHash and detach userId
        if (primaryPhoneHash) {
          await tx.transaction.updateMany({
            where: { userId },
            data: {
              userPhoneHash: primaryPhoneHash,
              userId: null,
            },
          });
        } else {
          await tx.transaction.updateMany({
            where: { userId },
            data: { userId: null },
          });
        }
        this.logger.debug(
          'Detached user from transactions with phone hash preserved',
          {
            ...ctx,
            step: 'detach_transactions',
          },
        );

        // 5. Update blocks: stamp blockedPhoneHash and detach blockedUserId
        if (primaryPhoneHash) {
          await tx.block.updateMany({
            where: { blockedUserId: userId },
            data: {
              blockedPhoneHash: primaryPhoneHash,
              blockedUserId: null,
            },
          });
        } else {
          await tx.block.updateMany({
            where: { blockedUserId: userId },
            data: { blockedUserId: null },
          });
        }
        this.logger.debug(
          'Detached user from blocks with phone hash preserved',
          {
            ...ctx,
            step: 'detach_blocks',
          },
        );

        // 6. Detach identities (revert to ghost identities so phone/email can be reclaimed cleanly)
        if (userIdentityIds.length > 0) {
          await tx.identity.updateMany({
            where: { id: { in: userIdentityIds } },
            data: {
              userId: null,
              isVerified: false,
              deletedAt: now,
            },
          });
          this.logger.debug('Detached identities to reclaimable ghost state', {
            ...ctx,
            step: 'detach_identities',
            count: userIdentityIds.length,
          });
        }

        // 7. Hard-delete the User record (cascading UserProfile, Devices, AuthCredentials, Notifications)
        await tx.user.delete({
          where: { id: userId },
        });
        this.logger.debug('User record and cascaded entities hard-deleted', {
          ...ctx,
          step: 'delete_user',
        });
      });
    } catch (dbError) {
      this.logger.error('Database account deletion transaction failed', {
        ...ctx,
        step: 'db_transaction',
        err: serializeError(dbError),
      });
      throw dbError;
    }

    // Step 3: Supabase Realtime & External Teardown
    await this.jwtAuthCacheService?.revokeUser(userId);
    this.eventEmitter.emit(USER_DELETED_EVENT, new UserDeletedEvent(userId));

    // Step 4: Audit & Telemetry
    this.emitAuditLog({
      actionType: AuditActionType.ACCOUNT_DELETED,
      userId: userId,
      ...(sanitizedReason && { metadata: { reason: sanitizedReason } }),
    });

    this.logger.event(LOG_EVENT.ACCOUNT_DELETED, {
      ...ctx,
    });
  }
}
