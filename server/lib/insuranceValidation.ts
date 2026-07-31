/** NPI check digit validation: Luhn over the CMS 80840 prefix + first 9 digits. */
export function isValidNpi(value: string | null | undefined): boolean {
  if (!value || !/^\d{10}$/.test(value)) return false;
  const digits = `80840${value.slice(0, 9)}`.split('').map(Number);
  let sum = 0;
  for (let index = digits.length - 1, double = true; index >= 0; index -= 1, double = !double) {
    const product = digits[index] * (double ? 2 : 1);
    sum += product > 9 ? product - 9 : product;
  }
  return (10 - (sum % 10)) % 10 === Number(value[9]);
}

/** A single fail-closed coverage invariant for every downstream consumer. */
export function isConfirmedActiveCoverage(
  coverageStatus: string | null | undefined,
  coverageActive: boolean,
  providerMode?: string | null,
): boolean {
  const status = coverageStatus?.trim().toLowerCase();
  const mode = providerMode?.trim().toLowerCase();
  if (!coverageActive) return false;
  if (status === 'verified') return mode === 'manual';
  return status === 'active' && mode === 'live';
}
