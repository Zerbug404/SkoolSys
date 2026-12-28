/**
 * Institutional Formula Injection Defense
 * Prepends single quote if field starts with formula trigger characters (=, +, -, @, \t, \r)
 */
export function sanitizeFormulaInjection(value: string | undefined | null): string {
  if (value === undefined || value === null) return '';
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

/**
 * RFC 4180 compliant CSV parser supporting UTF-8 BOM, CRLF/LF, and quoted multiline fields.
 */
export function parseCsvMatrix(csvText: string): string[][] {
  const cleaned = String(csvText || '').replace(/^\uFEFF/, '');
  const records: string[][] = [];
  let currentRow: string[] = [];
  let currentCell = '';
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i++) {
    const char = cleaned[i];
    if (inQuotes) {
      if (char === '"') {
        if (cleaned[i + 1] === '"') {
          currentCell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        currentCell += char;
      }
      continue;
    }

    if (char === '"') {
      inQuotes = true;
    } else if (char === ',') {
      currentRow.push(currentCell);
      currentCell = '';
    } else if (char === '\r' || char === '\n') {
      if (char === '\r' && cleaned[i + 1] === '\n') {
        i++;
      }
      currentRow.push(currentCell);
      if (currentRow.some((cell) => cell.trim() !== '')) {
        records.push(currentRow);
      }
      currentRow = [];
      currentCell = '';
    } else {
      currentCell += char;
    }
  }

  if (currentCell !== '' || currentRow.length > 0) {
    currentRow.push(currentCell);
    if (currentRow.some((cell) => cell.trim() !== '')) {
      records.push(currentRow);
    }
  }

  return records;
}

export function parseCsvWithMeta(csvText: string): {
  rawHeaders: string[];
  headers: string[];
  rows: Array<Record<string, string>>;
} {
  const matrix = parseCsvMatrix(csvText);
  if (matrix.length === 0) {
    return { rawHeaders: [], headers: [], rows: [] };
  }

  const rawHeaders = matrix[0].map((h) => h.trim().replace(/^['"]|['"]$/g, ''));
  const headers = rawHeaders.map((h) => h.toLowerCase().trim());
  const rows: Array<Record<string, string>> = [];

  for (let i = 1; i < matrix.length; i++) {
    const values = matrix[i];
    const row: Record<string, string> = {};
    headers.forEach((header, idx) => {
      if (!header) return;
      const val = (values[idx] ?? '').trim();
      row[header] = val;
      const rawHeader = rawHeaders[idx];
      if (rawHeader && rawHeader !== header) {
        row[rawHeader] = val;
      }
    });
    rows.push(row);
  }

  return { rawHeaders, headers, rows };
}

export function parseCsvRows(csvText: string): Array<Record<string, string>> {
  const matrix = parseCsvMatrix(csvText);
  if (matrix.length === 0) return [];

  const headers = matrix[0].map((h) => h.toLowerCase().trim().replace(/^['"]|['"]$/g, ''));
  const rows: Array<Record<string, string>> = [];

  for (let i = 1; i < matrix.length; i++) {
    const values = matrix[i];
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

export function buildCsvDocument(
  headers: string[],
  rows: Array<Array<string | number | null | undefined>>,
  options: { includeBom?: boolean; sanitizeFormula?: boolean } = {}
): string {
  const includeBom = options.includeBom ?? true;
  const sanitizeFormula = options.sanitizeFormula ?? true;
  const lines = [
    headers.map((h) => formatCsvCell(h, sanitizeFormula)).join(','),
    ...rows.map((row) => row.map((cell) => formatCsvCell(cell, sanitizeFormula)).join(','))
  ];
  const body = lines.join('\r\n') + '\r\n';
  return includeBom ? `\uFEFF${body}` : body;
}
