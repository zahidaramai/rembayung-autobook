import type { Page } from 'puppeteer';
import { createLogger } from './logger';

const log = createLogger('cf-monitor');

// --- Types ---

export type QueueStatus =
  | { state: 'waiting'; position?: number; estimatedWait?: string }
  | { state: 'released'; pageType: 'widget' | 'landing' }
  | { state: 'fully_booked' }
  | { state: 'error'; reason: string }
  | { state: 'captcha_detected' };

interface WaitOptions {
  timeout: number;
  pollInterval: number;
}

// --- Detection Patterns ---

const CF_WAITING_INDICATORS = [
  'waiting room',
  'giliran maya',
  'akan disegarkan semula secara automatik',
  'please wait',
  'you are now in line',
  'queue',
];

const WIDGET_RELEASED_INDICATORS = [
  'make a reservation',
  'select a date',
  'party size',
  'choose a time',
  'book a table',
  'reservation details',
];

const FULLY_BOOKED_INDICATORS = [
  'fully booked',
  'sold out',
  'no availability',
  'no available',
  'we are fully booked',
  'all slots',
];

const CAPTCHA_INDICATORS = [
  'cf-turnstile',
  'challenge-running',
  'cf-challenge',
  'hcaptcha',
  'g-recaptcha',
];

// --- Core Detection ---

/**
 * Check the current page state and return a QueueStatus.
 */
export async function checkQueueStatus(page: Page): Promise<QueueStatus> {
  try {
    const url = page.url();

    // Check URL-based redirects
    if (url.includes('/block/')) {
      return { state: 'fully_booked' };
    }

    // Get page content for text matching
    const content = await page.evaluate(() => {
      const title = document.title?.toLowerCase() ?? '';
      const body = document.body?.innerText?.toLowerCase() ?? '';
      const html = document.body?.innerHTML?.toLowerCase() ?? '';
      return { title, body, html };
    });

    // 1. Check for CAPTCHA first (highest priority)
    for (const indicator of CAPTCHA_INDICATORS) {
      if (content.html.includes(indicator)) {
        log.warn(`CAPTCHA detected: "${indicator}"`);
        return { state: 'captcha_detected' };
      }
    }

    // 2. Check for fully booked
    for (const indicator of FULLY_BOOKED_INDICATORS) {
      if (content.body.includes(indicator) || content.title.includes(indicator)) {
        log.info(`Fully booked detected: "${indicator}"`);
        return { state: 'fully_booked' };
      }
    }

    // 3. Check for CF Waiting Room
    const isWaiting =
      content.title.includes('waiting room') ||
      CF_WAITING_INDICATORS.some(
        (ind) => content.body.includes(ind) || content.title.includes(ind)
      );

    if (isWaiting) {
      // Try to extract queue position
      const position = await extractQueuePosition(page);
      return {
        state: 'waiting',
        ...(position.position !== undefined && { position: position.position }),
        ...(position.estimatedWait && {
          estimatedWait: position.estimatedWait,
        }),
      };
    }

    // 4. Check for widget / booking page loaded
    for (const indicator of WIDGET_RELEASED_INDICATORS) {
      if (content.body.includes(indicator)) {
        log.info(`Widget detected: "${indicator}"`);

        // Determine if it's a landing page or the actual widget
        const hasDatePicker = content.html.includes('calendar') ||
          content.html.includes('date-picker') ||
          content.html.includes('role="grid"');

        return {
          state: 'released',
          pageType: hasDatePicker ? 'widget' : 'landing',
        };
      }
    }

    // 5. Check if Umai React app root is present (SPA loaded)
    const hasReactRoot = await page.evaluate(() => {
      return !!(
        document.querySelector('#__next') ||
        document.querySelector('[data-reactroot]') ||
        document.querySelector('#root')
      );
    });

    if (hasReactRoot) {
      log.info('React app root detected — widget likely loaded');
      return { state: 'released', pageType: 'widget' };
    }

    // 6. If nothing matched, still waiting or unknown
    log.debug('No recognized page state — assuming still waiting');
    return { state: 'waiting' };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`Queue status check failed: ${msg}`);
    return { state: 'error', reason: msg };
  }
}

/**
 * Try to extract queue position or estimated wait from the CF waiting room page.
 */
async function extractQueuePosition(
  page: Page
): Promise<{ position?: number; estimatedWait?: string }> {
  try {
    return await page.evaluate(() => {
      const body = document.body?.innerText ?? '';
      const result: { position?: number; estimatedWait?: string } = {};

      // Look for patterns like "Position: 123" or "You are #45 in line"
      const posMatch = body.match(
        /(?:position|#|number)\s*:?\s*(\d+)/i
      );
      if (posMatch) {
        result.position = parseInt(posMatch[1], 10);
      }

      // Look for estimated wait time
      const waitMatch = body.match(
        /(?:estimated|wait|approximately)\s*:?\s*([\d]+\s*(?:min|sec|minute|second|hour)s?)/i
      );
      if (waitMatch) {
        result.estimatedWait = waitMatch[1];
      }

      return result;
    });
  } catch {
    return {};
  }
}

/**
 * Wait for the CF queue to release. Polls the page at `pollInterval` ms.
 * Resolves with the final QueueStatus when the queue releases, or rejects on timeout/error.
 */
export async function waitForQueueRelease(
  page: Page,
  options: WaitOptions
): Promise<QueueStatus> {
  const { timeout, pollInterval } = options;
  const startTime = Date.now();
  let lastLoggedState = '';

  log.info(
    `Waiting for CF queue release (timeout: ${Math.round(timeout / 1000)}s, poll: ${pollInterval}ms)`
  );

  while (Date.now() - startTime < timeout) {
    const status = await checkQueueStatus(page);

    switch (status.state) {
      case 'released':
        log.info(
          `Queue released! Page type: ${status.pageType} (waited ${Math.round((Date.now() - startTime) / 1000)}s)`
        );
        return status;

      case 'fully_booked':
        log.info('Fully booked detected while in queue');
        return status;

      case 'captcha_detected':
        log.warn('CAPTCHA detected in queue — cannot proceed automatically');
        return status;

      case 'error':
        log.error(`Error during queue monitoring: ${status.reason}`);
        return status;

      case 'waiting': {
        // Log position changes
        const stateKey = `waiting:${status.position ?? 'unknown'}`;
        if (stateKey !== lastLoggedState) {
          const posInfo = status.position
            ? ` (position: ${status.position})`
            : '';
          const waitInfo = status.estimatedWait
            ? ` (est: ${status.estimatedWait})`
            : '';
          log.info(`Still in queue${posInfo}${waitInfo}`);
          lastLoggedState = stateKey;
        }
        break;
      }
    }

    // Wait before next poll
    await sleep(pollInterval);
  }

  // Timeout reached
  const elapsed = Math.round((Date.now() - startTime) / 1000);
  log.error(`Queue wait timed out after ${elapsed}s`);
  return { state: 'error', reason: `Queue wait timed out after ${elapsed}s` };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
