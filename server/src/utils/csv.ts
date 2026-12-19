/**
 * Institutional Formula Injection Defense
 * Prepends single quote if field starts with formula trigger characters (=, +, -, @, \t, \r)
 */
export function sanitizeFormulaInjection(value: string | undefined | null): string {
  if (!value) return '';
  const str = String(value).trim();
  if (/^[=+\-@\t\r]/.test(str)) {
    return `'${str}`;
  }
  return str;
}

export function splitCsvLine(line: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === ',' && !inQuotes) {
      result.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  result.push(current);
  return result;
}

export function parseCsvRows(csvText: string): Array<Record<string, string>> {
  const cleaned = csvText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = cleaned.split('\n');
  if (lines.length === 0) return [];

  const headerLine = lines[0].trim();
  if (!headerLine) return [];

  const headers = splitCsvLine(headerLine).map((h) =>
    h.toLowerCase().trim().replace(/^['"]|['"]$/g, '')
  );
  const rows: Array<Record<string, string>> = [];

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const values = splitCsvLine(line);
    const row: Record<string, string> = {};
    headers.forEach((header, idx) => {
      if (!header) return;
      row[header] = (values[idx] || '').trim().replace(/^['"]|['"]$/g, '');
    });
    rows.push(row);
  }
  return rows;
}

export function formatCsvCell(
  value: string | number | null | undefined,
  sanitizeFormula: boolean = true
): string {
  if (value === null || value === undefined) return '""';
  const raw = sanitizeFormula ? sanitizeFormulaInjection(String(value)) : String(value).trim();
  return `"${raw.replace(/"/g, '""')}"`;
}


