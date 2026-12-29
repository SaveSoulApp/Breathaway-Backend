import { PrismaPg } from '@prisma/adapter-pg';
import {
  CurrencyCode,
  LegalDocumentType,
  PaymentGateway,
  PrismaClient,
  SubscriptionPlanStatus,
  SubscriptionPriceChangeType,
} from '@prisma/client';
import { Pool } from 'pg';

const databaseUrl = process.env.DIRECT_URL || process.env.DATABASE_URL;

if (!databaseUrl) {
  console.error(
    'Error: DATABASE_URL or DIRECT_URL environment variable is not set.',
  );
  process.exit(1);
}

const pool = new Pool({ connectionString: databaseUrl });
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

/**
 * Seeds canonical subscription plans (Gold, Silver, Basic).
 * Upserts by unique `slug` and lets Prisma `@default(ulid())` generate fresh,
 * environment-specific primary keys on creation without overwriting existing IDs.
 *
 * @returns Map of plan `slug` to its persisted `SubscriptionPlan.id`.
 */
async function seedSubscriptionPlans(
  client: PrismaClient,
): Promise<Map<string, string>> {
  console.log('Seeding subscription plans...');

  const plans = [
    {
      name: 'Gold Plan',
      description:
        'Unlock premium features, get priority matching, and receive 10 credits.',
      slug: 'likes-10',
      appleProductId: 'likes_10',
      googleProductId: 'likes_10',
      creditsGranted: 10,
      validityDays: 90,
      trialDurationDays: 0,
      sortOrder: 3,
      status: SubscriptionPlanStatus.ACTIVE,
    },
    {
      name: 'Silver Plan',
      description:
        'Unlock basic features, get priority matching, and receive 5 credits.',
      slug: 'likes-5',
      appleProductId: 'likes_5',
      googleProductId: 'likes_5',
      creditsGranted: 5,
      validityDays: 60,
      trialDurationDays: 0,
      sortOrder: 2,
      status: SubscriptionPlanStatus.ACTIVE,
    },
    {
      name: 'Basic Plan',
      description: 'Single like and 1 credits.',
      slug: 'likes-1',
      appleProductId: 'likes_1',
      googleProductId: 'likes_1',
      creditsGranted: 1,
      validityDays: 30,
      trialDurationDays: 0,
      sortOrder: 1,
      status: SubscriptionPlanStatus.ACTIVE,
    },
  ];

  const planIdBySlug = new Map<string, string>();

  for (const plan of plans) {
    const savedPlan = await client.subscriptionPlan.upsert({
      where: { slug: plan.slug },
      update: {
        name: plan.name,
        description: plan.description,
        appleProductId: plan.appleProductId,
        googleProductId: plan.googleProductId,
        creditsGranted: plan.creditsGranted,
        validityDays: plan.validityDays,
        trialDurationDays: plan.trialDurationDays,
        sortOrder: plan.sortOrder,
        status: plan.status,
      },
      create: {
        name: plan.name,
        description: plan.description,
        slug: plan.slug,
        appleProductId: plan.appleProductId,
        googleProductId: plan.googleProductId,
        creditsGranted: plan.creditsGranted,
        validityDays: plan.validityDays,
        trialDurationDays: plan.trialDurationDays,
        sortOrder: plan.sortOrder,
        status: plan.status,
      },
    });

    planIdBySlug.set(savedPlan.slug, savedPlan.id);
  }

  console.log(`Seeded ${plans.length} subscription plans successfully.`);
  return planIdBySlug;
}

/**
 * Seeds plan prices and records their initial audit trail in SubscriptionPlanPriceHistory.
 */
async function seedSubscriptionPlanPrices(
  client: PrismaClient,
  planIdBySlug: Map<string, string>,
): Promise<void> {
  console.log('Seeding subscription plan prices and audit history...');

  const prices = [
    {
      planSlug: 'likes-1',
      currencyCode: CurrencyCode.INR,
      countryCode: 'IN',
      originalPrice: 499.0,
      discountedPrice: null,
      discountStartsAt: null,
      discountEndsAt: null,
    },
    {
      planSlug: 'likes-5',
      currencyCode: CurrencyCode.INR,
      countryCode: 'IN',
      originalPrice: 1799.0,
      discountedPrice: null,
      discountStartsAt: null,
      discountEndsAt: null,
    },
    {
      planSlug: 'likes-10',
      currencyCode: CurrencyCode.INR,
      countryCode: 'IN',
      originalPrice: 2999.0,
      discountedPrice: null,
      discountStartsAt: null,
      discountEndsAt: null,
    },
    {
      planSlug: 'likes-1',
      currencyCode: CurrencyCode.USD,
      countryCode: 'US',
      originalPrice: 5.99,
      discountedPrice: null,
      discountStartsAt: null,
      discountEndsAt: null,
    },
    {
      planSlug: 'likes-5',
      currencyCode: CurrencyCode.USD,
      countryCode: 'US',
      originalPrice: 19.99,
      discountedPrice: null,
      discountStartsAt: null,
      discountEndsAt: null,
    },
    {
      planSlug: 'likes-10',
      currencyCode: CurrencyCode.USD,
      countryCode: 'US',
      originalPrice: 34.99,
      discountedPrice: null,
      discountStartsAt: null,
      discountEndsAt: null,
    },
  ];

  for (const price of prices) {
    const planId = planIdBySlug.get(price.planSlug);
    if (!planId) {
      throw new Error(
        `Missing persisted SubscriptionPlan ID for slug "${price.planSlug}".`,
      );
    }

    const savedPrice = await client.subscriptionPlanPrice.upsert({
      where: {
        planId_currencyCode_countryCode: {
          planId,
          currencyCode: price.currencyCode,
          countryCode: price.countryCode,
        },
      },
      update: {
        originalPrice: price.originalPrice,
        discountedPrice: price.discountedPrice,
        discountStartsAt: price.discountStartsAt,
        discountEndsAt: price.discountEndsAt,
      },
      create: {
        planId,
        currencyCode: price.currencyCode,
        countryCode: price.countryCode,
        originalPrice: price.originalPrice,
        discountedPrice: price.discountedPrice,
        discountStartsAt: price.discountStartsAt,
        discountEndsAt: price.discountEndsAt,
      },
    });

    const existingHistory = await client.subscriptionPlanPriceHistory.findFirst(
      {
        where: {
          priceId: savedPrice.id,
          changeType: SubscriptionPriceChangeType.INITIAL_PRICE,
        },
      },
    );

    if (!existingHistory) {
      await client.subscriptionPlanPriceHistory.create({
        data: {
          priceId: savedPrice.id,
          planId: savedPrice.planId,
          countryCode: savedPrice.countryCode,
          currencyCode: savedPrice.currencyCode,
          originalPrice: savedPrice.originalPrice,
          discountedPrice: savedPrice.discountedPrice,
          discountStartsAt: savedPrice.discountStartsAt,
          discountEndsAt: savedPrice.discountEndsAt,
          effectiveFrom: new Date(),
          effectiveTo: null,
          changeType: SubscriptionPriceChangeType.INITIAL_PRICE,
          changedByUserId: 'SYSTEM_SEED',
          changeReason: 'Initial baseline price seed',
        },
      });
    }
  }

  console.log(
    `Seeded ${prices.length} subscription plan prices and corresponding history logs successfully.`,
  );
}

/**
 * Seeds country-specific payment gateway routing rules.
 */
async function seedPaymentGatewayRoutes(client: PrismaClient): Promise<void> {
  console.log('Seeding payment gateway routes...');

  const routes = [
    {
      countryCode: 'IN',
      gateway: PaymentGateway.RAZORPAY,
      priority: 1,
      enabled: true,
      minAmount: null,
      maxAmount: null,
    },
    {
      countryCode: 'IN',
      gateway: PaymentGateway.CASHFREE,
      priority: 2,
      enabled: true,
      minAmount: null,
      maxAmount: null,
    },
    {
      countryCode: 'US',
      gateway: PaymentGateway.RAZORPAY,
      priority: 1,
      enabled: true,
      minAmount: null,
      maxAmount: null,
    },
  ];

  for (const route of routes) {
    await client.paymentGatewayRoute.upsert({
      where: {
        countryCode_gateway: {
          countryCode: route.countryCode,
          gateway: route.gateway,
        },
      },
      update: {
        priority: route.priority,
        enabled: route.enabled,
        minAmount: route.minAmount,
        maxAmount: route.maxAmount,
      },
      create: {
        countryCode: route.countryCode,
        gateway: route.gateway,
        priority: route.priority,
        enabled: route.enabled,
        minAmount: route.minAmount,
        maxAmount: route.maxAmount,
      },
    });
  }

  console.log(`Seeded ${routes.length} payment gateway routes successfully.`);
}

async function seedLegalDocuments(prisma: PrismaClient): Promise<void> {
  console.log('Seeding baseline legal document versions...');

  const initialDocs = [
    {
      type: LegalDocumentType.TERMS_OF_SERVICE,
      version: '1.0.0',
      title: 'Terms and Conditions',
      documentUrl: 'https://breathaway.app/terms',
      contentHash:
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      snapshotStoragePath: 'gs://breathaway-legal-archive/terms/v1.0.0.html',
      requiresReacceptance: true,
      changeSummary: 'Initial launch baseline version.',
      effectiveAt: new Date(),
      isActive: true,
    },
    {
      type: LegalDocumentType.PRIVACY_POLICY,
      version: '1.0.0',
      title: 'Privacy Policy',
      documentUrl: 'https://breathaway.app/privacy',
      contentHash:
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      snapshotStoragePath: 'gs://breathaway-legal-archive/privacy/v1.0.0.html',
      requiresReacceptance: true,
      changeSummary: 'Initial launch baseline version.',
      effectiveAt: new Date(),
      isActive: true,
    },
    {
      type: LegalDocumentType.CANCELLATION_POLICY,
      version: '1.0.0',
      title: 'Cancellation and Refund Policy',
      documentUrl: 'https://breathaway.app/cancellation-and-refund',
      contentHash:
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      snapshotStoragePath:
        'gs://breathaway-legal-archive/cancellation-and-refund/v1.0.0.html',
      requiresReacceptance: true,
      changeSummary: 'Initial launch baseline version.',
      effectiveAt: new Date(),
      isActive: true,
    },
  ];

  for (const doc of initialDocs) {
    await prisma.legalDocumentVersion.upsert({
      where: {
        type_version: {
          type: doc.type,
          version: doc.version,
        },
      },
      update: {},
      create: doc,
    });
  }
}

async function main(): Promise<void> {
  console.log('Starting database seeding...');
  const planIdBySlug = await seedSubscriptionPlans(prisma);
  await seedSubscriptionPlanPrices(prisma, planIdBySlug);
  await seedPaymentGatewayRoutes(prisma);
  await seedLegalDocuments(prisma);
  console.log('Database seeding completed successfully.');
}

main()
  .catch((e) => {
    console.error('Error during seeding:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
