// One-line logger: `<ISO time> <LEVEL> [<agent>] <message> {fields}`.
// Fields whose name looks like a credential are redacted, so an API key can
// never end up in a log by accident.
const SECRET_FIELD = /api.?key|authorization|token|secret|password/i;

function redact(fields) {
  if (!fields) return '';
  const safe = JSON.stringify(fields, (key, value) => (key && SECRET_FIELD.test(key) ? '[redacted]' : value));
  return safe === '{}' ? '' : ` ${safe}`;
}

export function createLogger(name, { sink = console, quiet = false } = {}) {
  const write = (level, message, fields) => {
    if (quiet && level === 'DEBUG') return;
    const line = `${new Date().toISOString()} ${level.padEnd(5)} [${name}] ${message}${redact(fields)}`;
    (level === 'ERROR' || level === 'WARN' ? sink.error : sink.log).call(sink, line);
  };
  return {
    debug: (message, fields) => write('DEBUG', message, fields),
    info: (message, fields) => write('INFO', message, fields),
    warn: (message, fields) => write('WARN', message, fields),
    error: (message, fields) => write('ERROR', message, fields),
  };
}
