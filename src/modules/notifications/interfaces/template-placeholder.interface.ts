/**
 * Primitive types supported by template placeholder inputs in admin verification UIs.
 */
export type PlaceholderValueType = 'string' | 'number' | 'boolean';

/**
 * Self-describing metadata for a single template placeholder key.
 * Enables admin frontends to render dynamic forms and lets StatusService
 * validate placeholder payloads before dispatching test notifications.
 */
export interface TemplatePlaceholderDefinition {
  key: string;
  label: string;
  type: PlaceholderValueType;
  required: boolean;
  description: string;
  example?: string | number | boolean;
  defaultValue?: string | number | boolean;
  allowedValues?: readonly string[];
}
