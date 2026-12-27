/**
 * Masks an email address for safe structured logging and diagnostic responses.
 * Preserves only the first and last character of the local part along with the domain.
 *
 * @param email - Raw email address string.
 * @returns Masked email address (e.g. `"o••••s@breathaway.app"` or `"••••@domain"`).
 */
export function maskEmail(email?: string | null): string {
  if (!email) {
    return '••••';
  }

  const [name, domain] = email.trim().split('@');
  if (!domain) {
    return '••••';
  }

  const maskedName =
    name.length <= 1
      ? '••••'
      : `${name.charAt(0)}••••${name.charAt(name.length - 1)}`;

  return `${maskedName}@${domain}`;
}
