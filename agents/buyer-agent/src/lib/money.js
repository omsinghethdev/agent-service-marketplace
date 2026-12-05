// Money is a decimal string (API_SPEC.md). Arithmetic uses BigInt units of
// 10^-8 (the API allows 8 decimal places), never floats.
const SCALE = 8;
const MONEY = /^\d{1,12}(\.\d{1,8})?$/;

export const isMoney = (value) => typeof value === 'string' && MONEY.test(value);

export function toUnits(amount) {
  if (!isMoney(amount)) throw new Error(`not a money amount: ${amount}`);
  const [int, frac = ''] = amount.split('.');
  return BigInt(int) * 10n ** BigInt(SCALE) + BigInt(frac.padEnd(SCALE, '0'));
}

// Formats with at least 2 decimals ("6.00", "6.125").
export function fromUnits(units) {
  const int = units / 10n ** BigInt(SCALE);
  let frac = (units % 10n ** BigInt(SCALE)).toString().padStart(SCALE, '0').replace(/0+$/, '');
  if (frac.length < 2) frac = frac.padEnd(2, '0');
  return `${int}.${frac}`;
}

const CENT = 10n ** BigInt(SCALE - 2);
export const floorToCents = (units) => (units / CENT) * CENT;
export const roundToCents = (units) => ((units + CENT / 2n) / CENT) * CENT;

// units × ratio, where ratio is a decimal string with up to 3 decimals ("0.85").
export function multiplyByRatio(units, ratio) {
  const [int, frac = ''] = ratio.split('.');
  const thousandths = BigInt(int) * 1000n + BigInt(frac.padEnd(3, '0').slice(0, 3));
  return (units * thousandths) / 1000n;
}

export const compareUnits = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
