/**
 * Shorten a Stellar address for alert text: first 4 chars, ellipsis, last 4 chars.
 * Example: CABC…WXYZ
 */
export function shortAddress(address: string): string {
  const trimmed = address.trim();
  if (trimmed.length <= 9) return trimmed;
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
}
