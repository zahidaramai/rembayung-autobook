import { spawn, execSync, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import puppeteer from 'puppeteer-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import type { Browser, Page } from 'puppeteer';
import { loadConfig, type AppConfig } from './utils/config';
import { createLogger, setDryRun, cleanOldLogs, closeLogger } from './logger';
import { nowMYT, todayAtMYT, msUntil, elapsedSince, isTodaySkipDay, formatLogTimestamp } from './utils/time';
import { Notifier, type BookingDetails } from './notifier';
import { captureScreenshot } from './screenshot';
import { cleanOldScreenshots } from './screenshot';
import { waitForQueueRelease, checkQueueStatus } from './cf-monitor';
import { execute as executeLayer1, type Layer1Result } from './layer1-claude';
import { execute as executeLayer2, type Layer2Result } from './layer2-puppeteer';

puppeteer.use(StealthPlugin());

const log = createLogger('orchestrator');

// --- Lock File ---

const LOCK_DIR = path.resolve(__dirname, '..', 'logs');
const LOCK_FILE = path.join(LOCK_DIR, 'orchestrator.lock');

function acquireLock(): boolean {
  try {
    if (!fs.existsSync(LOCK_DIR)) {
      fs.mkdirSync(LOCK_DIR, { recursive: true });
    }

    if (fs.existsSync(LOCK_FILE)) {
      const content = fs.readFileSync(LOCK_FILE, 'utf-8').trim();
      const pid = parseInt(content, 10);

      // Check if the process is still running
      if (pid && !isNaN(pid)) {
        try {
          process.kill(pid, 0); // Signal 0 = check if alive
          log.error(`Another instance is already running (PID ${pid})`);
          return false;
        } catch {
          // Process is dead — stale lock, we can take over
          log.warn(`Removing stale lock (PID ${pid} is dead)`);
        }
      }
    }

    fs.writeFileSync(LOCK_FILE, String(process.pid), 'utf-8');
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`Failed to acquire lock: ${msg}`);
    return false;
  }
}

function releaseLock(): void {
  try {
    if (fs.existsSync(LOCK_FILE)) {
      const content = fs.readFileSync(LOCK_FILE, 'utf-8').trim();
      // Only remove if it's our lock
      if (content === String(process.pid)) {
        fs.unlinkSync(LOCK_FILE);
      }
    }
  } catch {
    // Best-effort
  }
}

// --- State ---

let caffeinateProcess: ChildProcess | null = null;
let browser: Browser | null = null;
let notifier: Notifier | null = null;
let startTimeMs = 0;
let isShuttingDown = false;

// --- Helpers ---

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Run a promise with a timeout. Rejects with 'TIMEOUT' on expiry. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('TIMEOUT')), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

// --- Lifecycle ---

/** Prevent macOS from sleeping */
function startCaffeinate(): void {
  log.info('Starting caffeinate to prevent sleep');
  caffeinateProcess = spawn('caffeinate', ['-d', '-i'], {
    stdio: 'ignore',
    detached: true,
  });
  caffeinateProcess.unref();
}

function stopCaffeinate(): void {
  if (caffeinateProcess) {
    caffeinateProcess.kill();
    caffeinateProcess = null;
    log.info('Caffeinate released');
  }
}

/** Kill any stale Chromium processes spawned by Puppeteer from previous runs */
function killStalePuppeteerProcesses(): void {
  try {
    // Find Puppeteer-spawned Chromium processes (contain --remote-debugging)
    const result = execSync(
      "pgrep -f 'Chromium.*--remote-debugging' 2>/dev/null || true",
      { encoding: 'utf-8' }
    ).trim();

    if (result) {
      const pids = result.split('\n').filter(Boolean);
      log.warn(`Found ${pids.length} stale Puppeteer process(es) — killing`);
      for (const pid of pids) {
        try {
          process.kill(parseInt(pid, 10), 'SIGTERM');
        } catch {
          // Already dead
        }
      }
    }
  } catch {
    // pgrep not found or no matches — fine
  }
}

/** Launch Chrome browser and navigate to the target URL */
async function launchBrowser(url: string): Promise<{ browser: Browser; page: Page }> {
  log.info(`Launching Chrome → ${url}`);
  const b = await puppeteer.launch({
    headless: false,
    defaultViewport: { width: 1280, height: 900 },
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-blink-features=AutomationControlled',
      '--window-size=1280,900',
    ],
  });

  const page = await b.newPage();
  await page.setUserAgent(
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36'
  );
  await page.goto(url, { waitUntil: 'networkidle2', timeout: 30_000 });

  return { browser: b, page };
}

/** Full cleanup: close browser, release caffeinate, release lock, close logger */
async function cleanup(): Promise<void> {
  if (isShuttingDown) return; // Prevent double cleanup
  isShuttingDown = true;

  log.info('Running cleanup...');

  if (browser) {
    try {
      await browser.close();
      log.info('Browser closed');
    } catch {
      log.warn('Browser close failed — may already be closed');
    }
    browser = null;
  }

  stopCaffeinate();
  releaseLock();
  cleanOldLogs(7);
  cleanOldScreenshots(7);
  closeLogger();
}

// --- Signal Handlers ---

function setupSignalHandlers(): void {
  const gracefulShutdown = async (signal: string) => {
    log.warn(`Received ${signal} — shutting down gracefully`);
    try {
      await notifier?.notifyFailure(
        `Process interrupted (${signal})`,
        'Not reached',
        elapsedSince(startTimeMs)
      );
    } catch {
      // Best-effort notification
    }
    await cleanup();
    process.exit(0);
  };

  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

  process.on('uncaughtException', async (err) => {
    log.error(`Uncaught exception: ${err.message}`);
    try {
      await notifier?.notifyFailure(
        `Uncaught: ${err.message}`,
        'Not reached',
        elapsedSince(startTimeMs)
      );
    } catch {
      // Best-effort
    }
    await cleanup();
    process.exit(1);
  });

  process.on('unhandledRejection', async (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    log.error(`Unhandled rejection: ${msg}`);
    // Don't exit on unhandled rejection — let the main flow handle it
  });
}

// --- Pre-flight ---

/** Log deposit amount warning */
function logDepositWarning(config: AppConfig): void {
  const partySize = config.preferences.preferences.partySize.preferred;
  const perPax = config.preferences.payment.depositPerPax;
  const maxPax = config.preferences.preferences.partySize.max;
  const minDeposit = partySize * perPax;
  const maxDeposit = maxPax * perPax;

  log.info(
    `Deposit: RM${minDeposit} (${partySize} pax × RM${perPax}) — Wise card needs at least RM${minDeposit}-${maxDeposit}`
  );

  if (!config.flags.dryRun) {
    log.warn(
      `LIVE MODE: Wise card will be charged RM${minDeposit}+ — ensure sufficient balance`
    );
  }
}

// --- CLI Modes ---

/** Test notification mode: send a test Telegram message and exit */
async function runTestNotify(config: AppConfig): Promise<void> {
  log.info('Running --test-notify mode');
  const n = new Notifier(config.secrets.telegramBotToken, config.secrets.telegramChatId);
  await n.sendTest();
  log.info('Test notification complete');
}

// --- Main Flow ---

async function main(): Promise<void> {
  startTimeMs = Date.now();

  // Load config (validates env, parses CLI flags, loads preferences)
  let config: AppConfig;
  try {
    config = loadConfig();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[FATAL] Config validation failed: ${msg}`);
    process.exit(1);
  }

  // Apply dry-run mode
  if (config.flags.dryRun) {
    setDryRun(true);
  }

  // Set up signal handlers early
  setupSignalHandlers();

  log.info('=== Rembayung Auto-Booking System ===');
  log.info(`Time: ${formatLogTimestamp()}`);
  log.info(`Mode: ${config.flags.dryRun ? 'DRY RUN' : 'LIVE'}`);
  log.info(`PID: ${process.pid}`);

  // Initialize notifier
  notifier = new Notifier(
    config.secrets.telegramBotToken,
    config.secrets.telegramChatId
  );

  // --- Handle CLI modes ---

  if (config.flags.testNotify) {
    await runTestNotify(config);
    return;
  }

  // --- Pre-flight checks ---

  // Acquire process lock (prevent duplicate runs)
  if (!acquireLock()) {
    log.error('Could not acquire lock — another instance may be running. Aborting.');
    return;
  }

  // Check if today is a skip day (e.g., Friday)
  if (isTodaySkipDay(config.preferences.schedule.skipDays)) {
    const today = nowMYT().format('dddd');
    log.info(`Today is ${today} — skipping (configured skip day)`);
    releaseLock();
    return;
  }

  // Check if we're too late (past hard timeout)
  const hardTimeout = todayAtMYT(config.preferences.schedule.bookingOpenTime)
    .add(config.preferences.schedule.hardTimeoutMinutes, 'minute');
  if (nowMYT().isAfter(hardTimeout)) {
    log.warn(`Past hard timeout (${hardTimeout.format('HH:mm')}) — aborting`);
    releaseLock();
    return;
  }

  // Log deposit warning
  logDepositWarning(config);

  // Kill any stale Puppeteer processes from previous runs
  killStalePuppeteerProcesses();

  // --- Start ---

  startCaffeinate();

  // Set up hard timeout
  const hardTimeoutMs = msUntil(hardTimeout);
  const hardTimer = setTimeout(async () => {
    log.error('HARD TIMEOUT reached — killing everything');
    let screenshotPath: string | undefined;
    if (browser) {
      try {
        const pages = await browser.pages();
        if (pages.length > 0) {
          screenshotPath = await captureScreenshot(pages[0], 'hard-timeout');
        }
      } catch {
        // Browser may be unresponsive
      }
    }
    await notifier?.notifyTimeout(screenshotPath);
    await cleanup();
    process.exit(1);
  }, Math.max(hardTimeoutMs, 0));

  try {
    // Launch browser to CF waiting room
    const { baseUrl } = config.preferences.target;
    const partySize = config.preferences.preferences.partySize.preferred;
    const targetUrl = `${baseUrl}?party_size=${partySize}`;

    const launched = await launchBrowser(targetUrl);
    browser = launched.browser;
    const page = launched.page;

    await captureScreenshot(page, 'initial-load');

    // --- CF Queue ---

    log.info('Checking queue status...');
    const initialStatus = await checkQueueStatus(page);

    if (initialStatus.state === 'fully_booked') {
      log.info('Already fully booked');
      await captureScreenshot(page, 'fully-booked');
      await notifier.notifySoldOut(elapsedSince(startTimeMs));
      clearTimeout(hardTimer);
      await cleanup();
      return;
    }

    if (initialStatus.state === 'captcha_detected') {
      log.error('CAPTCHA detected — cannot proceed automatically');
      await captureScreenshot(page, 'captcha');
      await notifier.notifyFailure(
        'CAPTCHA detected',
        'Skipped (CAPTCHA)',
        elapsedSince(startTimeMs)
      );
      clearTimeout(hardTimer);
      await cleanup();
      return;
    }

    if (initialStatus.state === 'waiting') {
      log.info('In CF queue — waiting for release...');
      const queueResult = await waitForQueueRelease(page, {
        timeout: 10 * 60 * 1000,
        pollInterval: 500,
      });

      if (queueResult.state === 'fully_booked') {
        log.info('Sold out during queue wait');
        await notifier.notifySoldOut(elapsedSince(startTimeMs));
        clearTimeout(hardTimer);
        await cleanup();
        return;
      }

      if (queueResult.state !== 'released') {
        const reason =
          queueResult.state === 'error'
            ? queueResult.reason
            : `Queue ended in state: ${queueResult.state}`;
        log.error(`Queue failed: ${reason}`);
        await notifier.notifyFailure(
          reason,
          'Skipped (queue failed)',
          elapsedSince(startTimeMs)
        );
        clearTimeout(hardTimer);
        await cleanup();
        return;
      }
    }

    // Queue released (or was already on the widget)
    log.info(`Queue released! (${elapsedSince(startTimeMs)})`);
    await captureScreenshot(page, 'queue-released');

    // --- Layer 1: Claude-in-Chrome ---

    let layer1Result: Layer1Result | null = null;
    let layer1Reason = 'Skipped';

    if (!config.flags.puppeteerOnly) {
      log.info('Starting Layer 1 (Claude-in-Chrome)...');
      const layer1Timeout = config.preferences.failover.layer1TimeoutSeconds * 1000;

      try {
        layer1Result = await withTimeout(
          executeLayer1(page, config, layer1Timeout),
          layer1Timeout
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg === 'TIMEOUT') {
          log.warn('Layer 1 timed out');
          layer1Result = {
            success: false,
            reason: 'Timed out',
            screenshotPath: await captureScreenshot(page, 'layer1-timeout'),
          };
        } else {
          log.error(`Layer 1 error: ${msg}`);
          layer1Result = { success: false, reason: msg };
        }
      }

      if (layer1Result?.success) {
        log.info('Layer 1 succeeded!');
        const details: BookingDetails = {
          ...layer1Result.details,
          email: config.secrets.bookingEmail,
          method: 'layer1-claude',
          depositAmount:
            (layer1Result.details?.partySize ?? config.preferences.preferences.partySize.preferred) *
            config.preferences.payment.depositPerPax,
        };
        await notifier.notifySuccess(details);
        clearTimeout(hardTimer);
        await cleanup();
        return;
      }

      layer1Reason = layer1Result?.reason ?? 'Unknown failure';
      log.info(`Layer 1 failed: ${layer1Reason}`);

      // If sold out, don't bother with Layer 2
      if (layer1Reason === 'SOLD_OUT') {
        await notifier.notifySoldOut(elapsedSince(startTimeMs));
        clearTimeout(hardTimer);
        await cleanup();
        return;
      }
    } else {
      log.info('Layer 1 skipped (--puppeteer-only mode)');
    }

    // --- Layer 2: Puppeteer Stealth ---

    if (!config.preferences.failover.layer2Enabled && !config.flags.puppeteerOnly) {
      log.info('Layer 2 disabled in config');
      await notifier.notifyFailure(
        layer1Reason,
        'Layer 2 disabled',
        elapsedSince(startTimeMs),
        layer1Result?.screenshotPath
      );
      clearTimeout(hardTimer);
      await cleanup();
      return;
    }

    log.info('Starting Layer 2 (Puppeteer Stealth)...');

    // Close the Layer 1 browser — Layer 2 launches its own
    if (browser) {
      try {
        await browser.close();
      } catch {
        // May already be closed
      }
      browser = null;
    }

    const remainingMs = msUntil(hardTimeout);
    let layer2Result: Layer2Result;

    try {
      layer2Result = await withTimeout(
        executeLayer2(config),
        Math.max(remainingMs, 30_000)
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'TIMEOUT') {
        log.error('Layer 2 timed out');
        layer2Result = { success: false, reason: 'Timed out' };
      } else {
        log.error(`Layer 2 error: ${msg}`);
        layer2Result = { success: false, reason: msg };
      }
    }

    if (layer2Result.success) {
      log.info('Layer 2 succeeded!');
      const details: BookingDetails = {
        ...layer2Result.details,
        email: config.secrets.bookingEmail,
        method: 'layer2-puppeteer',
        depositAmount:
          (layer2Result.details?.partySize ?? config.preferences.preferences.partySize.preferred) *
          config.preferences.payment.depositPerPax,
      };
      await notifier.notifySuccess(details);
    } else {
      const layer2Reason = layer2Result.reason ?? 'Unknown failure';
      log.error(`Layer 2 failed: ${layer2Reason}`);

      if (layer2Reason === 'SOLD_OUT' || layer1Reason === 'SOLD_OUT') {
        await notifier.notifySoldOut(elapsedSince(startTimeMs));
      } else {
        await notifier.notifyFailure(
          layer1Reason,
          layer2Reason,
          elapsedSince(startTimeMs),
          layer2Result.screenshotPath ?? layer1Result?.screenshotPath
        );
      }
    }

    clearTimeout(hardTimer);
    await cleanup();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`Fatal error: ${msg}`);

    try {
      await notifier?.notifyFailure(
        msg,
        'Not reached',
        elapsedSince(startTimeMs)
      );
    } catch {
      log.error('Failed to send error notification');
    }

    clearTimeout(hardTimer);
    await cleanup();
    process.exit(1);
  }
}

// --- Entry Point ---

main().catch(async (err) => {
  console.error('Unhandled error:', err);
  await cleanup();
  process.exit(1);
});
