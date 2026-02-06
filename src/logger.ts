import * as fs from 'fs';
import * as path from 'path';
import { formatLogTimestamp, formatFileTimestamp, nowMYT } from './utils/time';

type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

const LOG_DIR = path.resolve(__dirname, '..', 'logs');
const SENSITIVE_PATTERNS = [
  // Mask card numbers: keep first 4 and last 4
  { pattern: /\b(\d{4})\d{8,12}(\d{4})\b/g, replacement: '$1****$2' },
  // Mask CVV
  { pattern: /\bcvv[:\s]*\d{3,4}\b/gi, replacement: 'cvv:***' },
];

let logFileStream: fs.WriteStream | null = null;
let currentLogDate: string | null = null;
let isDryRun = false;

function ensureLogDir(): void {
  if (!fs.existsSync(LOG_DIR)) {
    fs.mkdirSync(LOG_DIR, { recursive: true });
  }
}

function getLogStream(): fs.WriteStream {
  const today = nowMYT().format('YYYY-MM-DD');
  if (currentLogDate !== today || !logFileStream) {
    logFileStream?.end();
    ensureLogDir();
    const logPath = path.join(LOG_DIR, `${today}.log`);
    logFileStream = fs.createWriteStream(logPath, { flags: 'a' });
    currentLogDate = today;
  }
  return logFileStream;
}

function sanitize(message: string): string {
  let sanitized = message;
  for (const { pattern, replacement } of SENSITIVE_PATTERNS) {
    sanitized = sanitized.replace(pattern, replacement);
  }
  return sanitized;
}

function formatEntry(
  level: LogLevel,
  module: string,
  message: string
): string {
  const timestamp = formatLogTimestamp();
  const sanitized = sanitize(message);
  return `[${timestamp}] [${level}] [${module}] ${sanitized}`;
}

function write(level: LogLevel, module: string, message: string): void {
  const entry = formatEntry(level, module, message);

  // Console output
  switch (level) {
    case 'ERROR':
      console.error(entry);
      break;
    case 'WARN':
      console.warn(entry);
      break;
    case 'DEBUG':
      if (isDryRun) console.log(entry);
      break;
    default:
      console.log(entry);
  }

  // File output (always)
  const stream = getLogStream();
  stream.write(entry + '\n');
}

/** Create a scoped logger for a specific module */
export function createLogger(module: string) {
  return {
    debug: (msg: string) => write('DEBUG', module, msg),
    info: (msg: string) => write('INFO', module, msg),
    warn: (msg: string) => write('WARN', module, msg),
    error: (msg: string) => write('ERROR', module, msg),
  };
}

/** Set dry-run mode (enables DEBUG output to console) */
export function setDryRun(enabled: boolean): void {
  isDryRun = enabled;
}

/** Clean up log files older than N days */
export function cleanOldLogs(keepDays: number = 7): void {
  ensureLogDir();
  const cutoff = Date.now() - keepDays * 24 * 60 * 60 * 1000;
  const files = fs.readdirSync(LOG_DIR);
  for (const file of files) {
    if (!file.endsWith('.log')) continue;
    const filePath = path.join(LOG_DIR, file);
    const stat = fs.statSync(filePath);
    if (stat.mtimeMs < cutoff) {
      fs.unlinkSync(filePath);
    }
  }
}

/** Close the log stream (call before exit) */
export function closeLogger(): void {
  logFileStream?.end();
  logFileStream = null;
  currentLogDate = null;
}
