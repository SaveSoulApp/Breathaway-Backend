/**
 * Escapes HTML special characters to prevent markup or attribute injection.
 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Normalizes and sanitizes the frontend app URL for safe anchor href rendering.
 */
function sanitizeHrefUrl(rawUrl?: string): string {
  const fallback = 'https://breathaway.app/app';
  const candidate = rawUrl?.trim() || fallback;
  if (!/^https?:\/\//i.test(candidate)) {
    return fallback;
  }
  return escapeHtml(candidate.replace(/\/+$/, ''));
}

function wrapHtmlPage(title: string, bodyHtml: string): string {
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapeHtml(title)}</title>
    <style>
      * { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100vh;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 24px;
        -webkit-text-size-adjust: 100%;
        -ms-text-size-adjust: 100%;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif;
        background-color: #F0F2F5;
        color: #1A1A2E;
      }
      .card {
        width: 100%;
        max-width: 480px;
        background-color: #FFFFFF;
        border-radius: 16px;
        overflow: hidden;
        box-shadow: 0 4px 24px rgba(0, 0, 0, 0.08);
        text-align: center;
      }
      .header {
        background: linear-gradient(135deg, #6C63FF 0%, #4ECDC4 100%);
        padding: 28px 32px;
        color: #FFFFFF;
      }
      .brand {
        margin: 0;
        font-size: 22px;
        font-weight: 700;
        letter-spacing: -0.3px;
      }
      .content {
        padding: 36px 32px;
      }
      .badge {
        display: inline-block;
        padding: 6px 14px;
        border-radius: 999px;
        font-size: 13px;
        font-weight: 600;
        margin-bottom: 16px;
      }
      .badge--success {
        background-color: #ECFDF5;
        color: #065F46;
      }
      .badge--error {
        background-color: #FEF2F2;
        color: #991B1B;
      }
      h1 {
        margin: 0 0 12px 0;
        font-size: 22px;
        line-height: 1.3;
        color: #1A1A2E;
      }
      p {
        margin: 0 0 24px 0;
        font-size: 15px;
        line-height: 1.6;
        color: #4B5563;
      }
      .btn {
        display: inline-block;
        background-color: #6C63FF;
        color: #FFFFFF;
        text-decoration: none;
        font-size: 15px;
        font-weight: 600;
        padding: 12px 28px;
        border-radius: 999px;
      }
      .btn:hover {
        background-color: #5753D0;
      }
      .note {
        margin: 20px 0 0 0;
        font-size: 13px;
        color: #6B7280;
      }
      @media only screen and (max-width: 480px) {
        body {
          padding: 16px;
        }
        .header {
          padding: 24px 20px;
        }
        .content {
          padding: 28px 20px;
        }
        h1 {
          font-size: 20px;
        }
        .btn {
          display: block;
          width: 100%;
          padding: 12px 20px;
        }
      }
    </style>
  </head>
  <body>
    <main class="card">
      <div class="header">
        <p class="brand">BreathAway</p>
      </div>
      <div class="content">
        ${bodyHtml}
      </div>
    </main>
  </body>
</html>`;
}

/**
 * Renders the confirmation HTML page shown when a user clicks an email unsubscribe link.
 */
export function renderUnsubscribeSuccessHtml(options: {
  alreadyUnsubscribed: boolean;
  appUrl?: string;
}): string {
  const safeAppUrl = sanitizeHrefUrl(options.appUrl);
  const heading = options.alreadyUnsubscribed
    ? 'Already Unsubscribed'
    : 'You Are Unsubscribed';
  const copy = options.alreadyUnsubscribed
    ? 'Email notifications were already turned off for your BreathAway account.'
    : 'You will no longer receive notification emails from BreathAway.';

  return wrapHtmlPage(
    'Email Preferences Updated — BreathAway',
    `
      <span class="badge badge--success">Email Notifications Off</span>
      <h1>${escapeHtml(heading)}</h1>
      <p>${escapeHtml(copy)}</p>
      <a class="btn" href="${safeAppUrl}/settings/notifications">Manage All Preferences</a>
      <p class="note">You can re-enable email notifications anytime in your BreathAway settings.</p>
    `,
  );
}

/**
 * Renders a user-friendly error HTML page when an unsubscribe token is invalid, expired, or unknown.
 */
export function renderUnsubscribeErrorHtml(options: {
  message?: string;
  appUrl?: string;
}): string {
  const safeAppUrl = sanitizeHrefUrl(options.appUrl);
  const copy =
    options.message?.trim() ||
    'This unsubscribe link is invalid or has expired. Please update your email preferences in the BreathAway app.';

  return wrapHtmlPage(
    'Unsubscribe Link Invalid — BreathAway',
    `
      <span class="badge badge--error">Link Invalid or Expired</span>
      <h1>Unable to Process Request</h1>
      <p>${escapeHtml(copy)}</p>
      <a class="btn" href="${safeAppUrl}/settings/notifications">Open Notification Settings</a>
    `,
  );
}
