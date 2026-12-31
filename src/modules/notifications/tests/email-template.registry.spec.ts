import * as fs from 'fs';
import * as path from 'path';

import { EMAIL_TEMPLATE_MAP } from '@modules/notifications/email/email-template.registry';
import { EmailType } from '@modules/notifications/enums/email-type.enum';

const SYSTEM_INJECTED_KEYS = new Set([
  'appUrl',
  'logoUrl',
  'currentYear',
  'unsubscribeToken',
  'unsubscribeUrl',
  'body',
  'else',
]);

function extractHandlebarsKeys(source: string): Set<string> {
  const withoutComments = source.replace(/\{\{![\s\S]*?\}\}/g, '');
  const keys = new Set<string>();
  const blockOrExprRegex = /\{\{([#/>]?\s*[^}]+)\}\}/g;
  let match: RegExpExecArray | null;

  while ((match = blockOrExprRegex.exec(withoutComments)) !== null) {
    const inner = match[1].trim();
    if (inner.startsWith('/') || inner === 'else') continue;

    // Strip block prefix (#if, else if, #unless, etc.) and parentheses
    const cleaned = inner
      .replace(/^#(?:if|unless|each|with)\s+/, '')
      .replace(/^else(?:\s+if)?\s+/, '')
      .replace(/[()]/g, ' ');
    const tokens = cleaned.split(/\s+/).filter(Boolean);

    for (const token of tokens) {
      if (
        ['eq', 'gt', 'gte', 'lt', 'lte', 'pluralize', 'absoluteUrl'].includes(
          token,
        )
      ) {
        continue;
      }
      if (/^\d+$/.test(token) || /^['"].*['"]$/.test(token)) {
        continue;
      }
      if (
        /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(token) &&
        !SYSTEM_INJECTED_KEYS.has(token)
      ) {
        keys.add(token);
      }
    }
  }

  return keys;
}

describe('EmailTemplateRegistry', () => {
  const templatesDir = path.resolve(__dirname, '../templates');

  it('defines placeholder metadata for every EmailType matching its .hbs template and subject', () => {
    for (const emailType of Object.values(EmailType)) {
      const config = EMAIL_TEMPLATE_MAP[emailType];
      expect(config).toBeDefined();
      expect(config.description).toBeTruthy();

      const filePath = path.join(templatesDir, `${config.templateFile}.hbs`);
      const hbsSource = fs.readFileSync(filePath, 'utf-8');

      const referencedKeys = new Set([
        ...extractHandlebarsKeys(hbsSource),
        ...extractHandlebarsKeys(config.subject),
      ]);
      const declaredKeys = new Set(config.placeholders.map((p) => p.key));

      const missingKeys = Array.from(referencedKeys).filter(
        (key) => !declaredKeys.has(key),
      );
      expect({ emailType, missingKeys }).toEqual({
        emailType,
        missingKeys: [],
      });
    }
  });
});
