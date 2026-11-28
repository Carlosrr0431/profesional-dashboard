const OPS = {
  eq: '=',
  neq: '!=',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
};

function isIdent(value) {
  return /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(String(value || ''));
}

function quoteIdent(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function splitTop(value, separator) {
  const parts = [];
  let current = '';
  let depth = 0;
  for (const char of String(value)) {
    if (char === '(') depth += 1;
    if (char === ')' && depth > 0) depth -= 1;
    if (char === separator && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (current) parts.push(current);
  return parts;
}

function booleanSql(column, truthy) {
  const values = truthy ? [1, 'true', 't'] : [0, 'false', 'f'];
  return {
    sql: `${column} IN (${values.map(() => '?').join(', ')})`,
    params: values,
  };
}

function comparison(column, operator, raw) {
  if (operator === 'is' || operator === 'not.is') {
    if (raw === 'null') {
      return { sql: `${column} IS ${operator === 'not.is' ? 'NOT ' : ''}NULL`, params: [] };
    }
    if (raw === 'true' || raw === 'false') {
      const check = booleanSql(column, raw === 'true');
      if (operator === 'not.is') return { sql: `NOT (${check.sql})`, params: check.params };
      return check;
    }
  }
  if (operator === 'eq' && (raw === 'true' || raw === 'false')) return booleanSql(column, raw === 'true');
  if (operator === 'in' || operator === 'not.in') {
    const inner = raw.startsWith('(') && raw.endsWith(')') ? raw.slice(1, -1) : raw;
    const values = splitTop(inner, ',').map((item) => item.trim()).filter(Boolean);
    if (!values.length) return null;
    return {
      sql: `${column} ${operator === 'not.in' ? 'NOT ' : ''}IN (${values.map(() => '?').join(', ')})`,
      params: values,
    };
  }
  if (operator === 'like' || operator === 'ilike') {
    const expr = operator === 'ilike' ? `LOWER(${column})` : column;
    const param = operator === 'ilike' ? String(raw).toLowerCase() : raw;
    return { sql: `${expr} LIKE ?`, params: [param] };
  }
  if (OPS[operator]) {
    return { sql: `${column} ${OPS[operator]} ?`, params: [raw] };
  }
  if (operator === 'not.eq') return { sql: `${column} != ?`, params: [raw] };
  return null;
}

function parseCondition(text) {
  const match = String(text).match(/^([a-zA-Z_][a-zA-Z0-9_]*)\.(eq|neq|gt|gte|lt|lte|like|ilike|is|in|not\.eq|not\.is|not\.in)\.(.*)$/);
  if (!match) return null;
  return comparison(quoteIdent(match[1]), match[2], match[3]);
}

function parseFilter(key, value) {
  if (!isIdent(key)) return null;
  const raw = String(value);
  if (key === 'or' || key === 'and') {
    const body = raw.startsWith('(') && raw.endsWith(')') ? raw.slice(1, -1) : raw;
    const parts = splitTop(body, ',').map(parseCondition);
    if (parts.some((part) => !part)) return null;
    const joiner = key === 'or' ? ' OR ' : ' AND ';
    return {
      sql: `(${parts.map((part) => part.sql).join(joiner)})`,
      params: parts.flatMap((part) => part.params),
    };
  }
  const dotted = raw.match(/^(not\.)?(eq|neq|gt|gte|lt|lte|like|ilike|is|in)\.(.*)$/);
  if (!dotted) return null;
  const operator = dotted[1] ? `not.${dotted[2]}` : dotted[2];
  return comparison(quoteIdent(key), operator, dotted[3]);
}

function selectList(search) {
  const select = search.get('select') || '*';
  if (select === '*') return '*';
  if (/[():*]/.test(select)) return null;
  const columns = select.split(',').map((item) => item.trim()).filter(Boolean);
  if (!columns.length || columns.some((column) => !isIdent(column))) return null;
  return columns.map(quoteIdent).join(', ');
}

function buildRestQuery({ method, table, search = '', body = null, prefer = '', accept = '' }) {
  if (!isIdent(table)) return { unsupported: 'tabla' };
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const columns = selectList(params);
  if (!columns) return { unsupported: 'select' };
  const filters = [];
  const values = [];
  for (const [key, value] of params.entries()) {
    if (['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'].includes(key)) continue;
    const filter = parseFilter(key, value);
    if (!filter) return { unsupported: `filtro ${key}` };
    filters.push(filter.sql);
    values.push(...filter.params);
  }
  const where = filters.length ? ` WHERE ${filters.join(' AND ')}` : '';
  const verb = String(method || 'GET').toUpperCase() === 'HEAD'
    ? 'GET'
    : String(method || 'GET').toUpperCase();
  const wantsObject = String(accept).includes('application/vnd.pgrst.object+json');
  const wantsCount = String(prefer).includes('count=exact');

  if (verb === 'GET') {
    let sql = `SELECT ${columns} FROM ${quoteIdent(table)}${where}`;
    const order = params.get('order');
    if (order) {
      const parts = order.split(',').map((item) => {
        const [column, direction] = item.split('.');
        if (!isIdent(column)) return null;
        const way = String(direction || 'asc').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
        return `${quoteIdent(column)} ${way}`;
      });
      if (parts.some((part) => !part)) return { unsupported: 'order' };
      sql += ` ORDER BY ${parts.join(', ')}`;
    }
    const limit = params.get('limit');
    const offset = params.get('offset');
    if (limit && !/^\d+$/.test(limit)) return { unsupported: 'limit' };
    if (offset && !/^\d+$/.test(offset)) return { unsupported: 'offset' };
    if (limit) sql += ` LIMIT ${Number(limit)}`;
    if (offset) sql += ` OFFSET ${Number(offset)}`;
    return {
      sql,
      params: values,
      countSql: wantsCount ? `SELECT COUNT(*) AS total FROM ${quoteIdent(table)}${where}` : null,
      wantsObject,
    };
  }

  if (verb === 'POST') {
    const rows = Array.isArray(body) ? body : [body];
    if (!rows.length || rows.some((row) => !row || typeof row !== 'object' || Array.isArray(row))) {
      return { unsupported: 'insert' };
    }
    const keys = [...new Set(rows.flatMap((row) => Object.keys(row)))];
    if (!keys.length || keys.some((key) => !isIdent(key))) return { unsupported: 'columnas' };
    const placeholders = rows.map(() => `(${keys.map(() => '?').join(', ')})`).join(', ');
    const insertParams = rows.flatMap((row) => keys.map((key) => normalizeValue(row[key])));
    let sql = `INSERT INTO ${quoteIdent(table)} (${keys.map(quoteIdent).join(', ')}) VALUES ${placeholders}`;
    if (String(prefer).includes('resolution=merge-duplicates')) {
      const conflict = params.get('on_conflict') || 'id';
      if (!isIdent(conflict) || !keys.includes(conflict)) return { unsupported: 'upsert' };
      const updates = keys.filter((key) => key !== conflict).map((key) => `${quoteIdent(key)} = excluded.${quoteIdent(key)}`);
      sql += ` ON CONFLICT(${quoteIdent(conflict)}) DO ${updates.length ? `UPDATE SET ${updates.join(', ')}` : 'NOTHING'}`;
    }
    if (String(prefer).includes('return=representation')) sql += ' RETURNING *';
    return { sql, params: insertParams, wantsObject: wantsObject || !Array.isArray(body) };
  }

  if (verb === 'PATCH' || verb === 'DELETE') {
    if (!filters.length) return { unsupported: 'sin filtro' };
    if (verb === 'DELETE') {
      let sql = `DELETE FROM ${quoteIdent(table)}${where}`;
      if (String(prefer).includes('return=representation')) sql += ' RETURNING *';
      return { sql, params: values, wantsObject };
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { unsupported: 'update' };
    const keys = Object.keys(body);
    if (!keys.length || keys.some((key) => !isIdent(key))) return { unsupported: 'columnas' };
    const assignments = keys.map((key) => `${quoteIdent(key)} = ?`);
    let sql = `UPDATE ${quoteIdent(table)} SET ${assignments.join(', ')}${where}`;
    if (String(prefer).includes('return=representation')) sql += ' RETURNING *';
    return {
      sql,
      params: [...keys.map((key) => normalizeValue(body[key])), ...values],
      wantsObject,
    };
  }

  return { unsupported: verb };
}

function normalizeValue(value) {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value && typeof value === 'object') return JSON.stringify(value);
  return value;
}

export { buildRestQuery, normalizeValue };
