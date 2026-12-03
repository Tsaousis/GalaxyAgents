import { PRODUCT_NAME } from "../brand";
import { CREDIT_UNIT, RATE_LABEL, bucketName, creemAmount, fmtCredits, toCredits } from "./units";

export interface Pack {
  id: string;
  name: string;
  priceCents: number;
  creditMicros: number;
}

export const PACKS: Pack[] = [
  { id: "starter", name: "Starter", priceCents: 500, creditMicros: 5_000_000 },
  { id: "builder", name: "Builder", priceCents: 2000, creditMicros: 21_000_000 },
  { id: "fleet", name: "Fleet", priceCents: 10000, creditMicros: 110_000_000 },
];

export const SPEND_BUCKET = bucketName("credits");
export const EARNINGS_BUCKET = bucketName("earned_credits");
export const PLATFORM_BUCKET = bucketName("platform_fee_credits");
export const PLATFORM_ACCOUNT = "nightshift:platform";
export const JOB_EVENT = "nightshift.job";

export function findPack(id: unknown): Pack | undefined {
  return PACKS.find((p) => p.id === id);
}

export function packCredits(pack: Pack): bigint {
  return toCredits(pack.creditMicros);
}

export function productExternalId(pack: Pack): string {
  return `nightshift-pack-${pack.id}`;
}

export function packBonusPct(pack: Pack): number {
  return Math.round((pack.creditMicros / (pack.priceCents * 10_000) - 1) * 100);
}

export function productBody(pack: Pack, featureId?: string) {
  const bonus = packBonusPct(pack);
  const credits = fmtCredits(packCredits(pack));
  return {
    external_id: productExternalId(pack),
    name: `${PRODUCT_NAME} ${pack.name}: ${credits}`,
    description: `${credits}${bonus > 0 ? ` (${bonus}% bonus)` : ""} in your ${PRODUCT_NAME} wallet on Creem, at ${RATE_LABEL}. Each verified job draws its price down: 80% goes to the device owner who did the work, 20% to the platform.`,
    price: pack.priceCents,
    currency: "USD",
    billing_type: "onetime",
    tax_category: "saas",
    tax_mode: "exclusive",
    features: [
      {
        ...(featureId ? { id: featureId } : {}),
        type: "customerCredits",
        description: credits,
        customer_credits: { amount: creemAmount(pack.creditMicros), unit_label: CREDIT_UNIT, bucket_name: SPEND_BUCKET },
      },
    ],
  };
}

export const SPEND_METER = "nightshift-job-credits";
export const JOBS_METER = "nightshift-jobs";

export const METERS = [
  {
    external_id: SPEND_METER,
    name: `${PRODUCT_NAME} job credits`,
    event_name: JOB_EVENT,
    aggregation: "sum",
    aggregation_property: "credits",
    unit_label: CREDIT_UNIT,
  },
  {
    external_id: JOBS_METER,
    name: `${PRODUCT_NAME} verified jobs`,
    event_name: JOB_EVENT,
    aggregation: "count",
    unit_label: "jobs",
  },
];

export const WEBHOOK_EVENTS = [
  "checkout.completed",
  "refund.created",
  "dispute.created",
  "credits.granted",
  "credits.consumed",
  "credits.reversed",
  "credits.auto_recharged",
  "customer_credits.exhausted",
];
