import { AppError } from '../utils/AppError.js';

const LOCATIONS = ['params', 'query', 'body'];

// validate({ params?, query?, body? }) — each value is a Zod schema.
// Parsed (and coerced) values are stored on req.validated. Express 5 makes
// req.query a read-only getter, so request properties are never reassigned.
// Error details never echo submitted values.
export function validate(schemas) {
  return (req, _res, next) => {
    const validated = {};
    const issues = [];

    for (const location of LOCATIONS) {
      const schema = schemas[location];
      if (!schema) continue;

      const result = schema.safeParse(req[location] ?? {});
      if (result.success) {
        validated[location] = result.data;
      } else {
        for (const issue of result.error.issues) {
          issues.push({
            location,
            path: issue.path.map(String).join('.'),
            message: issue.message,
            code: issue.code,
          });
        }
      }
    }

    if (issues.length > 0) {
      throw new AppError('VALIDATION_ERROR', 'Request validation failed', { issues });
    }

    req.validated = validated;
    next();
  };
}
