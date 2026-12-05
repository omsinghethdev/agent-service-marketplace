// Money formatting (API_SPEC.md §1.1). Works on decimal strings only; amounts
// are never converted to floating-point numbers.

function splitDecimal(value) {
  const [integerPart, fractionPart = ''] = String(value).split('.');
  const integer = integerPart.replace(/^0+(?=\d)/, '');
  return { integer, fraction: fractionPart.replace(/0+$/, '') };
}

// "5.00000000" → "5.00", "7.12500000" → "7.125", "0.12345678" → "0.12345678".
export function formatMoney(value) {
  if (value === null || value === undefined) return null;
  const { integer, fraction } = splitDecimal(value);
  return `${integer}.${fraction.padEnd(2, '0')}`;
}

// Canonical form for equality checks: "5", "5.0" and "5.00000000" are equal.
export function canonicalMoney(value) {
  const { integer, fraction } = splitDecimal(value);
  return fraction ? `${integer}.${fraction}` : integer;
}
