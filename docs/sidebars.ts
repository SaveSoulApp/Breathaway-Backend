import type { SidebarsConfig } from '@docusaurus/plugin-content-docs';

const sidebars: SidebarsConfig = {
  // Modules Tab Sidebar - Detailed documentation for domain and infrastructure modules
  modulesSidebar: [
    'modules/overview',
    {
      type: 'category',
      label: 'Core & Infrastructure Modules',
      collapsed: false,
      items: [
        'modules/firebase',
        'modules/notifications',
        'modules/health',
        'modules/pubsub',
        'modules/maintenance',
        'modules/audit',
      ],
    },
    {
      type: 'category',
      label: 'Authentication & Identities',
      collapsed: false,
      items: [
        'modules/auth',
        'modules/one-time-passwords',
        'modules/identities',
        'modules/email-identities',
        'modules/social-identities',
        'modules/instagram',
        'modules/identity-workflows',
        'modules/devices',
      ],
    },
    {
      type: 'category',
      label: 'Users & Relationships',
      collapsed: false,
      items: [
        'modules/profiles',
        'modules/users',
        'modules/preferences',
        'modules/blocks',
        'modules/likes',
        'modules/matches',
        'modules/match-resolver',
        'modules/chats',
        'modules/reports',
        'modules/legal',
      ],
    },
    {
      type: 'category',
      label: 'Credits & Monetization',
      collapsed: false,
      items: [
        'modules/credits',
        'modules/subscriptions',
        'modules/subscription-plans-admin',
        'modules/payments',
        'modules/transactions',
        'modules/webhooks',
        'modules/admin',
      ],
    },
  ],

  // Engineering Tab Sidebar - Architecture, Database, Logging, BigQuery, Supabase, API, Deployment & Testing
  engineeringSidebar: [
    {
      type: 'category',
      label: 'Overview',
      collapsed: false,
      items: [
        'introduction',
        'getting-started',
        'folder-structure',
        'ai-skills',
      ],
    },
    {
      type: 'category',
      label: 'Architecture & Systems',
      collapsed: false,
      items: [
        'architecture',
        'architecture/payments',
        'architecture/domain-events',
        'architecture/database',
        'architecture/jwt-cache',
        'architecture/supabase-realtime',
        'architecture/logging',
        'architecture/http-client',
        'architecture/bigquery-insights',
        'architecture/maintenance-service',
        'architecture/cloud-run-optimization',
        'architecture/reverse-proxy-ip-resolution',
        'architecture/dsar-portability',
        'architecture/security-hardening',
        'architecture/redis-rate-limiting',
      ],
    },
    {
      type: 'category',
      label: 'Payments',
      collapsed: false,
      items: [
        'payments/setup-overview',
        'payments/stripe-setup',
        'payments/razorpay-setup',
        'payments/cashfree-setup',
      ],
    },
    {
      type: 'category',
      label: 'API Reference',
      collapsed: true,
      items: [
        'api/overview',
        'api/authentication',
        'api/conventions',
        'api/web-push',
      ],
    },
    {
      type: 'category',
      label: 'Operations & Reliability',
      collapsed: false,
      items: [
        'deployment',
        'secret-rotation',
        'supabase-jwt-setup',
        'testing',
        'load-testing',
        'troubleshooting',
      ],
    },
    {
      type: 'category',
      label: 'Reference',
      collapsed: true,
      items: ['faq', 'glossary'],
    },
  ],

  // Admin Tab Sidebar - Operational playbooks, financial controls, and admin guides
  adminSidebar: [
    {
      type: 'category',
      label: 'Operations & Governance',
      collapsed: false,
      items: ['admin/overview', 'admin/payments'],
    },
    {
      type: 'category',
      label: 'Platform Administration',
      collapsed: false,
      items: ['modules/subscription-plans-admin', 'modules/admin'],
    },
  ],

  // Spec Tab Sidebar - Product specifications, PRD standards, templates, and living feature requirements
  specSidebar: [
    {
      type: 'category',
      label: 'Product Specs & PRD Standards',
      collapsed: false,
      items: ['spec/overview', 'spec/prd-template'],
    },
    {
      type: 'category',
      label: 'Feature Requirements (PRDs)',
      collapsed: false,
      items: [
        'spec/features/matching-workflow',
        'spec/features/credit-system',
        'spec/features/chat-messaging',
      ],
    },
  ],
};

export default sidebars;
