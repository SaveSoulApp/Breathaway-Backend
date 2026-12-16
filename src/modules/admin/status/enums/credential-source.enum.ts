/**
 * Indicates where runtime provider credentials were resolved from during verification.
 */
export enum CredentialSource {
  GCP_SECRET_MANAGER = 'gcp_secret_manager',
  ENV_CONFIG = 'env_config',
  NONE = 'none',
}
