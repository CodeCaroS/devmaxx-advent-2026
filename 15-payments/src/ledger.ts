// Double-entry bookkeeping. Every movement of money is one transaction whose entries add up to zero.
// Positive: somebody owes us. Negative: we owe somebody.
export interface Entry {
  account: 'provider_receivable' | 'seller_payable' | 'platform_fees';
  cents: number;
}

/** Our fee: percent in basis points plus a fixed part, rounded half up, never more than the payment itself. */
export function feeCents(amountCents: number, basisPoints = 250, fixedCents = 25) {
  return Math.min(amountCents, Math.floor((amountCents * basisPoints + 5000) / 10_000) + fixedCents);
}

export function entriesFor(kind: 'charge' | 'refund', amountCents: number): Entry[] {
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) throw new Error('Amount must be a positive whole number of cents');
  // The seller pays the whole refund; the fee of the original payment is kept.
  if (kind === 'refund') return [{ account: 'provider_receivable', cents: -amountCents }, { account: 'seller_payable', cents: amountCents }];
  const fee = feeCents(amountCents);
  return [
    { account: 'provider_receivable', cents: amountCents },
    { account: 'seller_payable', cents: fee - amountCents },
    { account: 'platform_fees', cents: -fee },
  ].filter((e) => e.cents !== 0) as Entry[];
}
