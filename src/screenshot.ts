import * as fs from 'fs';
import * as path from 'path';
import { formatFileTimestamp } from './utils/time';
import { createLogger } from './logger';

const log = createLogger('screenshot');

const SCREENSHOTS_DIR = path.resolve(__dirname, '..', 'screenshots');

function ensureDir(): void {
  if (!fs.existsSync(SCREENSHOTS_DIR)) {
    fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
  }
}

/**
 * Capture a screenshot from a Puppeteer page.
 * Returns the full path to the saved screenshot.
 */
export async function captureScreenshot(
  page: { screenshot: (opts: Record<string, unknown>) => Promise<unknown> },
  label: string
): Promise<string> {
  ensureDir();
  const filename = `${formatFileTimestamp()}_${label}.png`;
  const filepath = path.join(SCREENSHOTS_DIR, filename);

  try {
    await page.screenshot({ path: filepath, fullPage: true });
    log.info(`Screenshot saved: ${filename}`);
    return filepath;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`Screenshot failed: ${msg}`);
    return '';
  }
}

/**
 * Get the screenshots directory path.
 */
export function getScreenshotsDir(): string {
  return SCREENSHOTS_DIR;
}

/**
 * Clean up screenshots older than N days.
 */
export function cleanOldScreenshots(keepDays: number = 7): void {
  ensureDir();
  const cutoff = Date.now() - keepDays * 24 * 60 * 60 * 1000;
  const files = fs.readdirSync(SCREENSHOTS_DIR);
  let cleaned = 0;

  for (const file of files) {
    if (!file.endsWith('.png')) continue;
    const filePath = path.join(SCREENSHOTS_DIR, file);
    const stat = fs.statSync(filePath);
    if (stat.mtimeMs < cutoff) {
      fs.unlinkSync(filePath);
      cleaned++;
    }
  }

  if (cleaned > 0) {
    log.info(`Cleaned ${cleaned} old screenshot(s)`);
  }
}
