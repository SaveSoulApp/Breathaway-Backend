import {
  renderUnsubscribeErrorHtml,
  renderUnsubscribeSuccessHtml,
} from '../utils/unsubscribe-html.renderer';

describe('unsubscribe-html.renderer', () => {
  describe('renderUnsubscribeSuccessHtml', () => {
    it('renders mobile-responsive HTML with viewport meta and static CSS rules', () => {
      const html = renderUnsubscribeSuccessHtml({
        alreadyUnsubscribed: false,
        appUrl: 'https://breathaway.app/app/',
      });

      expect(html).toContain('<!DOCTYPE html>');
      expect(html).toContain(
        '<meta name="viewport" content="width=device-width, initial-scale=1.0" />',
      );
      expect(html).toContain('-webkit-text-size-adjust: 100%;');
      expect(html).toContain('@media only screen and (max-width: 480px)');
      expect(html).toContain('You Are Unsubscribed');
      expect(html).toContain(
        'href="https://breathaway.app/app/settings/notifications"',
      );
    });

    it('renders already-unsubscribed copy idempotently', () => {
      const html = renderUnsubscribeSuccessHtml({
        alreadyUnsubscribed: true,
        appUrl: 'https://breathaway.app/app',
      });

      expect(html).toContain('Already Unsubscribed');
      expect(html).toContain(
        'Email notifications were already turned off for your BreathAway account.',
      );
    });

    it('sanitizes unsafe appUrl schemes and prevents CSS or HTML injection', () => {
      const html = renderUnsubscribeSuccessHtml({
        alreadyUnsubscribed: false,
        appUrl: 'javascript:alert(1)',
      });

      expect(html).not.toContain('javascript:');
      expect(html).toContain(
        'href="https://breathaway.app/app/settings/notifications"',
      );
    });
  });

  describe('renderUnsubscribeErrorHtml', () => {
    it('escapes custom error messages and keeps <style> blocks strictly static', () => {
      const injectedPayload = '<script>alert("xss")</script>';
      const html = renderUnsubscribeErrorHtml({
        message: injectedPayload,
        appUrl: 'https://breathaway.app/app" onclick="alert(1)',
      });

      const styleMatch = html.match(/<style>([\s\S]*?)<\/style>/);
      expect(styleMatch).not.toBeNull();
      expect(styleMatch?.[1]).not.toContain('script');
      expect(styleMatch?.[1]).not.toContain('alert');

      expect(html).not.toContain('<script>');
      expect(html).toContain(
        '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;',
      );
      expect(html).toContain('&quot;');
    });
  });
});
