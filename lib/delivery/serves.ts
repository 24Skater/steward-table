/** Whether a delivery zone covers a postcode. Safe to import in the browser. */
export function serves(zone: { postalCodes: string[] }, postalCode: string): boolean {
  const code = postalCode.trim().toUpperCase();
  return !!code && zone.postalCodes.some((p) => p.trim().toUpperCase() === code);
}
