import fs from 'node:fs';
import { TextDecoder } from 'node:util';

export function readContactsFromCsv(csvPath) {
  const text = decodeCsv(fs.readFileSync(csvPath)).replace(/^\uFEFF/, '');
  const rows = parseCsv(text);
  if (rows.length < 2) {
    return [];
  }

  const headers = rows[0].map((value) => value.trim());
  return rows.slice(1)
    .map((row, index) => toContact(headers, row, index + 2))
    .filter((contact) => contact.name || contact.company);
}

function decodeCsv(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF) {
    return new TextDecoder('utf-8').decode(buffer);
  }

  const utf8 = new TextDecoder('utf-8').decode(buffer);
  const replacementCount = (utf8.match(/\uFFFD/g) || []).length;
  if (replacementCount === 0) {
    return utf8;
  }

  try {
    return new TextDecoder('shift_jis').decode(buffer);
  } catch {
    return utf8;
  }
}

function toContact(headers, row, lineNumber) {
  const record = {};
  headers.forEach((header, index) => {
    record[header] = row[index] || '';
  });

  const lastName = pick(record, ['姓', 'Last Name', 'LastName', 'last_name']);
  const firstName = pick(record, ['名', 'First Name', 'FirstName', 'first_name']);
  const fullName = pick(record, ['氏名', '名前', 'Name', 'Full Name', 'full_name']);
  const company = pick(record, ['会社名', '会社', '勤務先', 'Company', 'Organization', 'organization']);

  const joinedName = [lastName, firstName].filter(Boolean).join(' ').trim();
  const name = fullName || joinedName;

  return {
    lineNumber,
    name: clean(name),
    company: clean(company),
    record
  };
}

function pick(record, keys) {
  for (const key of keys) {
    if (record[key] && String(record[key]).trim()) {
      return String(record[key]).trim();
    }
  }
  return '';
}

function clean(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];

    if (char === '"') {
      if (inQuotes && next === '"') {
        field += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }

    if (char === ',' && !inQuotes) {
      row.push(field);
      field = '';
      continue;
    }

    if ((char === '\n' || char === '\r') && !inQuotes) {
      if (char === '\r' && next === '\n') {
        i += 1;
      }
      row.push(field);
      if (row.some((value) => value !== '')) {
        rows.push(row);
      }
      row = [];
      field = '';
      continue;
    }

    field += char;
  }

  row.push(field);
  if (row.some((value) => value !== '')) {
    rows.push(row);
  }

  return rows;
}
