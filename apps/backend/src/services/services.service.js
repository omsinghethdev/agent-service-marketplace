import { query, withTransaction } from '../config/db.js';
import { AppError } from '../utils/AppError.js';
import { canonicalMoney, formatMoney } from '../utils/money.js';
import { resolveSort } from '../schemas/common.js';
import { SERVICE_SORT_FIELDS } from '../schemas/services.schemas.js';

// Seller service offerings (PRD.md FR-13–FR-14b, API_SPEC.md §6).

const SERVICE_COLUMNS = `s.id, s.seller_id, s.service_type, s.title, s.description, s.base_price, s.currency,
  s.est_delivery_seconds, s.is_active, s.created_at, s.updated_at`;

// API field → column, and how to compare old and new values, for PATCH.
const UPDATABLE_FIELDS = {
  title: { column: 'title', same: (a, b) => a === b },
  description: { column: 'description', same: (a, b) => (a ?? null) === (b ?? null) },
  basePrice: { column: 'base_price', same: (a, b) => canonicalMoney(a) === canonicalMoney(b) },
  estDeliverySeconds: { column: 'est_delivery_seconds', same: (a, b) => a === b },
  isActive: { column: 'is_active', same: (a, b) => a === b },
};

export function toServiceResource(row) {
  return {
    id: row.id,
    sellerId: row.seller_id,
    serviceType: row.service_type,
    title: row.title,
    description: row.description,
    basePrice: formatMoney(row.base_price),
    currency: row.currency,
    estDeliverySeconds: row.est_delivery_seconds,
    isActive: row.is_active,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function createService(sellerId, input) {
  const { rows } = await query(
    `INSERT INTO services AS s (seller_id, service_type, title, description, base_price, currency, est_delivery_seconds)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING ${SERVICE_COLUMNS}`,
    [
      sellerId,
      input.serviceType,
      input.title,
      input.description ?? null,
      input.basePrice,
      input.currency,
      input.estDeliverySeconds,
    ],
  );
  return rows[0];
}

export async function getServiceById(serviceId) {
  const { rows } = await query(`SELECT ${SERVICE_COLUMNS} FROM services s WHERE s.id = $1`, [serviceId]);
  return rows[0] ?? null;
}

export async function listServices({ serviceType, sellerId, isActive, limit, offset, sort }) {
  const params = [isActive, serviceType ?? null, sellerId ?? null];
  const where = `s.is_active = $1
    AND ($2::text IS NULL OR s.service_type = $2)
    AND ($3::uuid IS NULL OR s.seller_id = $3)`;
  const { column, direction } = resolveSort(sort, SERVICE_SORT_FIELDS);

  const [items, count] = await Promise.all([
    query(
      `SELECT ${SERVICE_COLUMNS} FROM services s WHERE ${where}
        ORDER BY ${column} ${direction}, s.id ${direction}
        LIMIT $4 OFFSET $5`,
      [...params, limit, offset],
    ),
    query(`SELECT count(*)::int AS total FROM services s WHERE ${where}`, params),
  ]);
  return { rows: items.rows, total: count.rows[0].total };
}

// PATCH /services/:serviceId. The caller is an active seller (checked by the
// route); ownership is checked here under a row lock.
export async function updateService(sellerId, serviceId, changes) {
  return withTransaction(async (client) => {
    const { rows } = await client.query(`SELECT ${SERVICE_COLUMNS} FROM services s WHERE s.id = $1 FOR UPDATE`, [
      serviceId,
    ]);
    const current = rows[0];
    if (!current) throw new AppError('NOT_FOUND', 'Service not found');
    if (current.seller_id !== sellerId) {
      throw new AppError('FORBIDDEN', 'Sellers may only modify their own services');
    }

    const changed = Object.keys(changes).filter(
      (field) => !UPDATABLE_FIELDS[field].same(changes[field], current[UPDATABLE_FIELDS[field].column]),
    );
    if (changed.length === 0) return current;

    const sets = [];
    const params = [];
    for (const field of changed) {
      params.push(changes[field] ?? null);
      sets.push(`${UPDATABLE_FIELDS[field].column} = $${params.length}`);
    }
    sets.push('updated_at = now()');
    params.push(serviceId);

    const updated = await client.query(
      `UPDATE services AS s SET ${sets.join(', ')} WHERE s.id = $${params.length} RETURNING ${SERVICE_COLUMNS}`,
      params,
    );
    return updated.rows[0];
  });
}
