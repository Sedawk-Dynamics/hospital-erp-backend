/**
 * CSV for the lab report-card and partner-statement exports (item 054).
 *
 * RFC-4180 quoting, plus a guard against spreadsheet formula injection: a
 * patient or test name typed as `=HYPERLINK(...)` must open as text in Excel,
 * not run. Text cells starting with = + - @ or a tab/CR get a leading quote.
 * Numbers are written as numbers, so a negative margin stays a number.
 */

export type CsvCell = string | number | null | undefined;

export function csvCell(value: CsvCell): string {
  if (value == null) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  let s = String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Header row + rows. Starts with a BOM so Excel reads ₹ and Indian names correctly. */
export function toCsv(headers: string[], rows: CsvCell[][]): string {
  const lines = [headers.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))];
  return `\ufeff${lines.join('\r\n')}\r\n`;
}
