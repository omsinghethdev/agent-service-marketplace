import { mockPaymentProvider } from './mockPaymentProvider.js';

// Payment providers available in this build (ARCHITECTURE.md §5.2).
// RealX402PaymentProvider (x402 + Hedera Testnet) is P1 and pending
// validation (PRD.md §12); it is not implemented, so it is not listed here.
const PROVIDERS = Object.freeze({ mock: mockPaymentProvider });

export function getPaymentProvider(name) {
  return Object.hasOwn(PROVIDERS, name) ? PROVIDERS[name] : null;
}
