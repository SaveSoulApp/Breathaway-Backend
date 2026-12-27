import { IdentityType } from '@prisma/client';

import { NotificationType } from '../enums/notification-type.enum';
import type { TemplatePlaceholderDefinition } from '../interfaces/template-placeholder.interface';

/**
 * LiteApp WhatsApp API Template Configuration & Contract
 *
 * Endpoint: POST https://www.liteapp.store/api/routes/plugins/whatsapp/send
 * Headers: Authorization: Bearer <LITEAPP_WHATSAPP_KEY>, Content-Type: application/json
 *
 * Variable Mapping Guidelines (LiteApp -> Meta WhatsApp Cloud API):
 *
 * 1. Message Body Placeholders ({{1}}, {{2}}, ...):
 *    - Must be provided as an ordered string array under the `variables` key:
 *      `"variables": ["Priya", "OptionalSecondParam"]`
 *    - Each index in the array maps sequentially to the positional placeholder
 *      in the approved template body (e.g. index 0 -> {{1}}, index 1 -> {{2}}).
 *    - Example: Body "Hi {{1}}!" -> `"variables": ["Priya"]`
 *
 * 2. Dynamic Button CTA URL (e.g. https://www.breathaway.app/{{1}}):
 *    - Must be provided as a string under the `buttonUrlVariable` key:
 *      `"buttonUrlVariable": "matches"`
 *    - LiteApp injects this string into the dynamic URL button component.
 *    - Example: Button "https://www.breathaway.app/{{1}}" -> `"buttonUrlVariable": "matches"`
 *      resolves to https://www.breathaway.app/matches.
 *
 * 3. Static Templates (No Variables):
 *    - If a template has static body text and static button URLs (or no buttons),
 *      neither `variables` nor `buttonUrlVariable` should be included in the payload
 *      (e.g., WELCOME template breathaway_new_user_login).
 */
export interface WhatsAppTemplateConfig {
  /** The canonical Meta-approved template name registered in LiteApp / Meta Business Manager */
  template: string;
  /** The template language code (e.g., 'en') */
  language: string;
  /** Human-readable summary of when this template is triggered */
  description: string;
  /** Structured metadata describing placeholders accepted by this template */
  placeholders: readonly TemplatePlaceholderDefinition[];
  /**
   * Transforms raw domain notification data into LiteApp's expected payload format.
   * Returns an object that is spread directly into the LiteApp POST request body.
   */
  buildPayload?: (data: Record<string, unknown>) => Record<string, unknown>;
}

/**
 * Registry mapping domain NotificationType to WhatsApp template configuration.
 */
export const WHATSAPP_TEMPLATE_MAP: Partial<
  Record<NotificationType, WhatsAppTemplateConfig>
> = {
  /**
   * New match notification:
   * Uses dynamic CTA button URL pointing to /matches.
   */
  [NotificationType.NEW_MATCH]: {
    template: 'breathaway_new_match_v2',
    language: 'en',
    description:
      'Sent to both users when a mutual match occurs, with a dynamic CTA button URL.',
    placeholders: [
      {
        key: 'buttonUrlVariable',
        label: 'CTA Button URL Path',
        type: 'string',
        required: false,
        description:
          'Dynamic path suffix appended to https://www.breathaway.app/ for the CTA button.',
        example: 'matches',
        defaultValue: 'matches',
      },
    ],
    buildPayload: (data) => ({
      ...data,
      buttonUrlVariable:
        typeof data.buttonUrlVariable === 'string' &&
        data.buttonUrlVariable.trim().length > 0
          ? data.buttonUrlVariable.trim()
          : 'matches',
    }),
  },

  /**
   * Welcome notification on first login:
   * Static template with 0 body variables and static CTA button.
   */
  [NotificationType.WELCOME]: {
    template: 'breathaway_new_user_login',
    language: 'en',
    description:
      'Static welcome message sent on a user first login (no dynamic placeholders).',
    placeholders: [],
  },

  /**
   * Sender confirmation for like sent:
   * Uses dynamic CTA button URL pointing to /alerts.
   */
  [NotificationType.LIKE_SENT]: {
    template: 'breathaway_like_sent',
    language: 'en',
    description:
      'Sent to a user confirming their secret like was recorded, with a dynamic CTA button URL.',
    placeholders: [
      {
        key: 'buttonUrlVariable',
        label: 'CTA Button URL Path',
        type: 'string',
        required: false,
        description:
          'Dynamic path suffix appended to https://www.breathaway.app/ for the CTA button.',
        example: 'alerts',
        defaultValue: 'alerts',
      },
    ],
    buildPayload: (data) => ({
      ...(typeof data.buttonUrlVariable === 'string'
        ? { buttonUrlVariable: data.buttonUrlVariable }
        : { buttonUrlVariable: 'alerts' }),
    }),
  },

  /**
   * Recipient alert when liked by someone:
   * - Body contains "{{1}}" placeholder -> sent as `"variables": ["<name>"]`.
   * - Button is a static URL (https://www.breathaway.app/) -> no buttonUrlVariable needed by default.
   */
  [NotificationType.LIKE_RECEIVED]: {
    template: 'breathaway_someone_liked_you_v3',
    language: 'en',
    description:
      'Notifies a recipient that someone liked them on BreathAway without a masked sender clue.',
    placeholders: [
      {
        key: 'name',
        label: 'Recipient First Name',
        type: 'string',
        required: false,
        description:
          'Recipient first name injected into body {{1}} (falls back to "there" if omitted).',
        example: 'Priya',
        defaultValue: 'there',
      },
      {
        key: 'buttonUrlVariable',
        label: 'CTA Button URL Path',
        type: 'string',
        required: false,
        description:
          'Optional dynamic path suffix for the template URL button when applicable.',
        example: 'alerts',
      },
    ],
    buildPayload: (data) => buildLikeReceivedPayload(data, false),
  },

  /**
   * Recipient alert when liked with a masked sender identity hint.
   * Template body:
   * "Hi {{1}}, you have an update on Breathaway.
   *
   * Someone who knows you have liked you. They left this hint about who they are: {{2}} ..."
   * - Body placeholders:
   *   - {{1}} = recipient name
   *   - {{2}} = clue phrase with masked sender hint:
   *     - PHONE: "their number is 91999XXXXXXX"
   *     - INSTAGRAM: "their Insta ID is @jXXXXdXXX9"
   */
  [NotificationType.LIKE_RECEIVED_WITH_HINT]: {
    template: 'breathaway_someone_liked_you_hint_v2',
    language: 'en_US',
    description:
      'Notifies a recipient that someone liked them and includes a masked phone or Instagram clue.',
    placeholders: [
      {
        key: 'name',
        label: 'Recipient First Name',
        type: 'string',
        required: false,
        description:
          'Recipient first name injected into body {{1}} (falls back to "there" if omitted).',
        example: 'Priya',
        defaultValue: 'there',
      },
      {
        key: 'maskedHint',
        label: 'Masked Identity Hint',
        type: 'string',
        required: true,
        description:
          'Masked phone number or Instagram handle formatted into body {{2}}.',
        example: '91999XXXXXXX',
      },
      {
        key: 'hintIdentityType',
        label: 'Hint Identity Type',
        type: 'string',
        required: false,
        description:
          'Determines clue phrasing (number vs. Instagram handle); auto-detected from @ prefix when omitted.',
        example: 'PHONE',
        allowedValues: ['PHONE', 'INSTAGRAM'],
      },
      {
        key: 'buttonUrlVariable',
        label: 'CTA Button URL Path',
        type: 'string',
        required: false,
        description:
          'Optional dynamic path suffix for the template URL button when applicable.',
        example: 'alerts',
      },
    ],
    buildPayload: (data) => buildLikeReceivedPayload(data, true),
  },
};

function buildLikeReceivedPayload(
  data: Record<string, unknown>,
  includeHint: boolean,
): Record<string, unknown> {
  const name =
    typeof data.name === 'string' && data.name.trim().length > 0
      ? data.name.trim()
      : 'there';
  const hasExplicitVariables =
    Array.isArray(data.variables) && data.variables.length > 0;
  const maskedHint =
    typeof data.maskedHint === 'string' && data.maskedHint.trim().length > 0
      ? data.maskedHint.trim()
      : '';

  if (includeHint && !hasExplicitVariables && !maskedHint) {
    throw new Error(
      'LIKE_RECEIVED_WITH_HINT requires a non-empty maskedHint when variables are not provided',
    );
  }

  const defaultVariables = includeHint
    ? [name, formatLikeReceivedHint(maskedHint, data.hintIdentityType)]
    : [name];
  const variables = hasExplicitVariables ? data.variables : defaultVariables;
  const payload: Record<string, unknown> = { variables };
  if (
    typeof data.buttonUrlVariable === 'string' &&
    data.buttonUrlVariable.trim().length > 0
  ) {
    payload.buttonUrlVariable = data.buttonUrlVariable.trim();
  }
  return payload;
}

function formatLikeReceivedHint(
  maskedHint: string,
  hintIdentityType: unknown,
): string {
  if (!maskedHint) {
    return '';
  }

  const isInstagram =
    hintIdentityType === IdentityType.INSTAGRAM ||
    (!hintIdentityType && maskedHint.startsWith('@'));

  return isInstagram
    ? `their Insta ID is ${maskedHint}`
    : `their number is ${maskedHint}`;
}
