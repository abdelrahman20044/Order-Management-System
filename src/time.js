export function utcDateTime(value) {
  if (value == null) return null;
  // Use JavaScript to apply the offset, then retain the SQL datetime2 fractional precision.
  const instant = new Date(value);
  const year = instant.getUTCFullYear();
  if (!year || year < 1 || year > 9999) return null;
  const seconds = instant.toISOString().slice(0,19);
  const fraction = value.match(/\.(\d+)/)?.[1] ?? '';
  if (fraction.length > 7) return null;
  return `${seconds}.${fraction.padEnd(7, '0')}`;
}

