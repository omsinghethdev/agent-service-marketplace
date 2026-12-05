// Helpers for mapping PostgreSQL errors to API errors using the explicit
// constraint names from the migrations (DATABASE_SCHEMA.md §1).

const UNIQUE_VIOLATION = '23505';

export function isUniqueViolation(err, constraint) {
  return err?.code === UNIQUE_VIOLATION && (constraint === undefined || err.constraint === constraint);
}
