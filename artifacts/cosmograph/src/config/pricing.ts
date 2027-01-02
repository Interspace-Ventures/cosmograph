// Member-facing membership price, in one place. Membership is one plan:
// $50/year, auto-renewing, the same every year (Samir 4043266b, 2027-01-01).
// The amount charged comes from the Stripe Price the server is configured with
// (convex/lib/billingConfig.ts STRIPE_PRICE_ANNUAL); the server refuses a
// configured price whose amount doesn't match, so this label can't drift from
// what Stripe charges without checkout failing closed.
export const MEMBERSHIP_PRICE = "$50";
export const MEMBERSHIP_PER_YEAR = `${MEMBERSHIP_PRICE}/year`;
