import { pool, withTransaction } from '../config/db.js';
import { computeCogs, r2 } from '../utils/money.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';
import {
  audit, findByKey, getSettings, insufficient, isDuplicateKeyError, lockParty, lockProducts, nextRef,
} from './common.js';
import { lineAmount } from '../utils/units.js';

export async function getSale(db, id) {
  const [[sale]] = await db.query(
    `SELECT s.*, c.name AS customer_name,
       (SELECT COALESCE(SUM(amount), 0) FROM customer_payments WHERE sale_id = s.id AND status = 'active') AS received_amount
     FROM sales s LEFT JOIN customers c ON c.id = s.customer_id WHERE s.id = ?`,
    [id]
  );
  if (!sale) throw notFound('Sale not found');
  const [lines] = await db.query(
    `SELECT sl.*, p.name AS product_name, p.code AS product_code, p.set_name, p.part
     FROM sale_lines sl JOIN products p ON p.id = sl.product_id WHERE sl.sale_id = ? ORDER BY sl.id`,
    [id]
  );
  return { ...sale, remaining_amount: r2(sale.total_amount - sale.received_amount), lines };
}

export async function listSales({ from, to, customer_id, search, limit = 200 }) {
  const where = [];
  const params = [];
  if (from) { where.push('s.sale_date >= ?'); params.push(from); }
  if (to) { where.push('s.sale_date <= ?'); params.push(to); }
  if (customer_id) { where.push('s.customer_id = ?'); params.push(customer_id); }
  if (search) { where.push('(s.ref LIKE ? OR c.name LIKE ?)'); params.push(`%${search}%`, `%${search}%`); }
  const [rows] = await pool.query(
    `SELECT s.id, s.ref, s.sale_date, s.customer_id, c.name AS customer_name, s.subtotal, s.discount, s.total_amount,
       s.status, s.notes,
       (SELECT COALESCE(SUM(amount), 0) FROM customer_payments WHERE sale_id = s.id AND status = 'active') AS received_amount
     FROM sales s LEFT JOIN customers c ON c.id = s.customer_id
     ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY s.sale_date DESC, s.id DESC LIMIT ?`,
    [...params, Number(limit)]
  );
  const bySale = new Map();
  if (rows.length) {
    const [lineRows] = await pool.query(
      `SELECT sl.sale_id, sl.quantity, sl.suit_group, sl.suits, p.name, p.set_name
       FROM sale_lines sl JOIN products p ON p.id = sl.product_id WHERE sl.sale_id IN (?) ORDER BY sl.id`,
      [rows.map((r) => r.id)]
    );
    for (const row of lineRows) {
      if (!bySale.has(row.sale_id)) bySale.set(row.sale_id, []);
      bySale.get(row.sale_id).push(row);
    }
  }
  return rows.map((r) => ({
    ...r,
    items: describeItems(bySale.get(r.id) ?? []),
    remaining_amount: r2(r.total_amount - r.received_amount),
  }));
}

function priceLines(inputLines, suitGroups) {
  const groups = new Map(suitGroups.map((g) => [g.group, g]));
  if (groups.size !== suitGroups.length) throw badRequest('Duplicate suit group');
  const lines = inputLines.map((l) => ({ ...l }));

  for (const line of lines) {
    if (line.suit_group == null) {
      if (line.rate === undefined) throw badRequest('Enter a rate for every fabric line');
      line.line_total = lineAmount(line.quantity, line.rate, line.rate_unit);
    } else if (!groups.has(line.suit_group)) {
      throw badRequest('A suit line has no matching suit group');
    }
  }

  for (const group of groups.values()) {
    const members = lines.filter((l) => l.suit_group === group.group);
    if (!members.length) throw badRequest('A suit group has no fabric lines');
    const total = r2(group.suits * group.suit_rate);
    const yards = members.reduce((sum, l) => sum + l.quantity, 0);
    let allocated = 0;
    members.forEach((line, index) => {
      line.line_total = index === members.length - 1 ? r2(total - allocated) : r2((line.quantity / yards) * total);
      allocated = r2(allocated + line.line_total);
      line.rate = Math.round((line.line_total / line.quantity) * 10000) / 10000;
      line.rate_unit = 'yard';
      line.suits = group.suits;
      line.suit_rate = group.suit_rate;
    });
  }
  return lines;
}

function describeItems(lines) {
  const parts = [];
  const seen = new Set();
  const suitCounts = new Map();
  for (const l of lines) {
    if (l.suit_group == null) {
      parts.push(`${l.name} (${Number(l.quantity)} yd)`);
    } else if (!seen.has(l.suit_group)) {
      seen.add(l.suit_group);
      const key = l.set_name || l.name;
      suitCounts.set(key, (suitCounts.get(key) ?? 0) + Number(l.suits));
    }
  }
  for (const [name, count] of suitCounts) parts.push(`${name} (${count} suit)`);
  return parts.join(', ');
}

function allocateDiscount(lines, subtotal, discount) {
  if (discount <= 0 || subtotal <= 0) return lines.map(() => 0);
  let allocated = 0;
  return lines.map((line, index) => {
    if (index === lines.length - 1) return r2(discount - allocated);
    const share = r2((line.line_total / subtotal) * discount);
    allocated = r2(allocated + share);
    return share;
  });
}

async function prepareSale(conn, input) {
  const products = await lockProducts(conn, input.lines.map((l) => l.product_id));
  const { allow_oversell: allowOversell } = await getSettings(conn);

  const lines = priceLines(input.lines, input.suit_groups ?? []);
  const subtotal = r2(lines.reduce((sum, l) => sum + l.line_total, 0));
  if (input.discount > subtotal) throw badRequest('Discount cannot be more than the sale subtotal');
  const total = r2(subtotal - input.discount);
  if (input.received_amount > total) throw badRequest('Amount received cannot be more than the total sale amount');
  if (!input.customer_id && input.received_amount < total) {
    throw badRequest('Walk-in sales must be fully paid. Select a customer to record a credit sale');
  }

  const state = new Map([...products.entries()].map(([pid, p]) => [pid, {
    stockQty: p.stock_qty, stockValue: p.stock_value, lastCost: p.purchase_cost, product: p,
  }]));
  const shares = allocateDiscount(lines, subtotal, input.discount);

  lines.forEach((line, index) => {
    const s = state.get(line.product_id);
    if (!s.product.is_active) throw badRequest(`${s.product.name} is inactive`);
    if (!allowOversell && line.quantity > s.stockQty) throw insufficient(s.product, s.stockQty);
    line.cogs = computeCogs(s, line.quantity);
    line.discount_share = shares[index];
    s.stockQty = r2(s.stockQty - line.quantity);
    s.stockValue = r2(s.stockValue - line.cogs);
  });

  return { lines, subtotal, total, state };
}

const CHUNK = 200;

async function insertChunked(conn, sql, rows) {
  for (let i = 0; i < rows.length; i += CHUNK) {
    await conn.query(sql, [rows.slice(i, i + CHUNK)]);
  }
}

async function writeSaleLines(conn, saleId, saleDate, { lines, state }) {
  await insertChunked(
    conn,
    `INSERT INTO sale_lines (sale_id, product_id, quantity, rate, rate_unit, suit_group, suits, suit_rate, line_total, discount_share, cogs) VALUES ?`,
    lines.map((l) => [saleId, l.product_id, l.quantity, l.rate, l.rate_unit, l.suit_group ?? null, l.suits ?? null,
      l.suit_rate ?? null, l.line_total, l.discount_share, l.cogs])
  );
  await insertChunked(
    conn,
    `INSERT INTO stock_movements (product_id, movement_type, quantity, value_change, ref_type, ref_id, movement_date) VALUES ?`,
    lines.map((l) => [l.product_id, 'sale', -l.quantity, -l.cogs, 'sale', saleId, saleDate])
  );
  for (const [pid, s] of state.entries()) {
    const sold = lines.filter((l) => l.product_id === pid).reduce((sum, l) => sum + l.quantity, 0);
    await conn.query(
      'UPDATE products SET stock_qty = ?, stock_value = ?, sold_qty = sold_qty + ? WHERE id = ?',
      [s.stockQty, s.stockValue, sold, pid]
    );
  }
}

async function returnSaleStock(conn, saleId, oldLines) {
  const perProduct = new Map();
  for (const line of oldLines) {
    const t = perProduct.get(line.product_id) || { qty: 0, cogs: 0 };
    t.qty += Number(line.quantity);
    t.cogs += Number(line.cogs);
    perProduct.set(line.product_id, t);
  }
  for (const [pid, t] of perProduct) {
    await conn.query(
      `UPDATE products SET stock_qty = stock_qty + ?, stock_value = stock_value + ?,
         sold_qty = sold_qty - ? WHERE id = ?`,
      [t.qty, t.cogs, t.qty, pid]
    );
  }
  const [[{ today }]] = await conn.query('SELECT CURDATE() AS today');
  await insertChunked(
    conn,
    `INSERT INTO stock_movements (product_id, movement_type, quantity, value_change, ref_type, ref_id, movement_date) VALUES ?`,
    oldLines.map((l) => [l.product_id, 'sale_cancel', l.quantity, l.cogs, 'sale', saleId, today])
  );
}

export async function createSale(input, userId) {
  const existing = await findByKey(pool, 'sales', input.idempotency_key);
  if (existing) return { sale: await getSale(pool, existing), duplicate: true };

  try {
    const id = await withTransaction(async (conn) => {
      if (input.customer_id) await lockParty(conn, 'customers', input.customer_id, 'Customer');
      const prepared = await prepareSale(conn, input);

      const ref = await nextRef(conn, 'sale', 'SL');
      const [result] = await conn.query(
        `INSERT INTO sales (ref, sale_date, customer_id, subtotal, discount, total_amount, notes, idempotency_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [ref, input.sale_date, input.customer_id ?? null, prepared.subtotal, input.discount, prepared.total, input.notes ?? null,
          input.idempotency_key ?? null]
      );
      const saleId = result.insertId;
      await writeSaleLines(conn, saleId, input.sale_date, prepared);

      if (input.received_amount > 0) {
        await conn.query(
          `INSERT INTO customer_payments (customer_id, sale_id, payment_date, amount, notes)
           VALUES (?, ?, ?, ?, 'Received at sale')`,
          [input.customer_id ?? null, saleId, input.sale_date, input.received_amount]
        );
      }
      await audit(conn, userId, 'create', 'sale', saleId, `${ref} total ${prepared.total} received ${input.received_amount}`);
      return saleId;
    });
    return { sale: await getSale(pool, id), duplicate: false };
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      const existingId = await findByKey(pool, 'sales', input.idempotency_key);
      if (existingId) return { sale: await getSale(pool, existingId), duplicate: true };
    }
    throw err;
  }
}

export async function updateSale(id, input, userId) {
  await withTransaction(async (conn) => {
    const [[sale]] = await conn.query('SELECT * FROM sales WHERE id = ? FOR UPDATE', [id]);
    if (!sale) throw notFound('Sale not found');
    if (sale.status === 'cancelled') throw conflict('A cancelled sale cannot be edited');

    const partyIds = [...new Set([sale.customer_id, input.customer_id].filter(Boolean))].sort((a, b) => a - b);
    for (const partyId of partyIds) await lockParty(conn, 'customers', partyId, 'Customer');

    const [oldLines] = await conn.query('SELECT * FROM sale_lines WHERE sale_id = ?', [id]);
    await lockProducts(conn, [...oldLines.map((l) => l.product_id), ...input.lines.map((l) => l.product_id)]);
    await returnSaleStock(conn, id, oldLines);
    await conn.query('DELETE FROM sale_lines WHERE sale_id = ?', [id]);

    const prepared = await prepareSale(conn, input);

    await conn.query(
      `UPDATE sales SET sale_date = ?, customer_id = ?, subtotal = ?, discount = ?, total_amount = ?, notes = ? WHERE id = ?`,
      [input.sale_date, input.customer_id ?? null, prepared.subtotal, input.discount, prepared.total, input.notes ?? null, id]
    );
    await writeSaleLines(conn, id, input.sale_date, prepared);

    await conn.query('UPDATE customer_payments SET customer_id = ? WHERE sale_id = ?', [input.customer_id ?? null, id]);
    const [[{ received }]] = await conn.query(
      "SELECT COALESCE(SUM(amount), 0) AS received FROM customer_payments WHERE sale_id = ? AND status = 'active'", [id]
    );
    if (r2(received) !== r2(input.received_amount)) {
      await conn.query("UPDATE customer_payments SET status = 'void' WHERE sale_id = ? AND status = 'active'", [id]);
      if (input.received_amount > 0) {
        await conn.query(
          `INSERT INTO customer_payments (customer_id, sale_id, payment_date, amount, notes)
           VALUES (?, ?, ?, ?, 'Received at sale (edited)')`,
          [input.customer_id ?? null, id, input.sale_date, input.received_amount]
        );
      }
    }
    await audit(conn, userId, 'update', 'sale', id, `${sale.ref} edited, total ${prepared.total} received ${input.received_amount}`);
  });
  return getSale(pool, id);
}

export async function cancelSale(id, userId) {
  await withTransaction(async (conn) => {
    const [[sale]] = await conn.query('SELECT * FROM sales WHERE id = ? FOR UPDATE', [id]);
    if (!sale) throw notFound('Sale not found');
    if (sale.status === 'cancelled') throw conflict('Sale is already cancelled');

    const [lines] = await conn.query('SELECT * FROM sale_lines WHERE sale_id = ?', [id]);
    await lockProducts(conn, lines.map((l) => l.product_id));

    for (const line of lines) {
      await conn.query(
        `UPDATE products SET stock_qty = stock_qty + ?, stock_value = stock_value + ?,
           sold_qty = sold_qty - ? WHERE id = ?`,
        [line.quantity, line.cogs, line.quantity, line.product_id]
      );
      await conn.query(
        `INSERT INTO stock_movements (product_id, movement_type, quantity, value_change, ref_type, ref_id, movement_date)
         VALUES (?, 'sale_cancel', ?, ?, 'sale', ?, CURDATE())`,
        [line.product_id, line.quantity, line.cogs, id]
      );
    }
    await conn.query("UPDATE sales SET status = 'cancelled', cancelled_at = NOW() WHERE id = ?", [id]);
    await conn.query("UPDATE customer_payments SET status = 'void' WHERE sale_id = ? AND status = 'active'", [id]);
    await audit(conn, userId, 'cancel', 'sale', id, `${sale.ref} cancelled`);
  });
}