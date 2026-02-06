import { execSync, spawn } from 'child_process';
import type { Page } from 'puppeteer';
import { createLogger } from './logger';
import { captureScreenshot } from './screenshot';
import type { AppConfig } from './utils/config';
import { loadClaudePrompt } from './utils/config';

const log = createLogger('layer1-claude');

// --- Types ---

export interface Layer1Result {
  success: boolean;
  reason?: string;
  details?: {
    date?: string;
    session?: string;
    partySize?: number;
    bookingRef?: string;
  };
  screenshotPath?: string;
}

// --- Constants ---

/** How often to poll the page for booking completion (ms) */
const POLL_INTERVAL = 1_000;

/** Delay after activating Claude before polling starts (ms) */
const ACTIVATION_SETTLE_DELAY = 3_000;

// --- Success / Failure Detection ---

const SUCCESS_PATTERNS = [
  'booking confirmed',
  'reservation confirmed',
  'thank you for your reservation',
  'booking reference',
  'successfully booked',
  'confirmation number',
  'payment successful',
];

const FAILURE_PATTERNS = [
  'sold out',
  'fully booked',
  'no availability',
  'payment failed',
  'card declined',
  'error',
];

/**
 * Poll the page to detect if the booking was completed or failed.
 */
async function detectOutcome(
  page: Page
): Promise<{ status: 'success' | 'failure' | 'pending'; detail?: string }> {
  try {
    const result = await page.evaluate(
      (successPats: string[], failurePats: string[]) => {
        const body = document.body?.innerText?.toLowerCase() ?? '';
        const url = window.location.href.toLowerCase();

        // Check URL for confirmation path
        if (
          url.includes('confirm') ||
          url.includes('success') ||
          url.includes('thank')
        ) {
          return { status: 'success' as const, detail: 'confirmation URL detected' };
        }

        // Check body text for success
        for (const pattern of successPats) {
          if (body.includes(pattern)) {
            return { status: 'success' as const, detail: pattern };
          }
        }

        // Check body text for failure
        for (const pattern of failurePats) {
          if (body.includes(pattern)) {
            return { status: 'failure' as const, detail: pattern };
          }
        }

        return { status: 'pending' as const };
      },
      SUCCESS_PATTERNS,
      FAILURE_PATTERNS
    );
    return result;
  } catch {
    return { status: 'pending' };
  }
}

/**
 * Extract booking details from the confirmation page.
 */
async function extractBookingDetails(
  page: Page
): Promise<Layer1Result['details']> {
  try {
    return await page.evaluate(() => {
      const body = document.body?.innerText ?? '';
      const details: {
        date?: string;
        session?: string;
        partySize?: number;
        bookingRef?: string;
      } = {};

      // Booking reference
      const refMatch = body.match(
        /(?:ref|reference|booking\s*(?:id|number|ref)|confirmation)\s*:?\s*#?\s*([A-Z0-9-]{5,})/i
      );
      if (refMatch) details.bookingRef = refMatch[1];

      // Date
      const dateMatch = body.match(
        /(?:date|on)\s*:?\s*(\d{1,2}[\s/.-]\w{3,}[\s/.-]\d{2,4}|\d{4}-\d{2}-\d{2})/i
      );
      if (dateMatch) details.date = dateMatch[1];

      // Session/time
      const sessionMatch = body.match(
        /(?:session|time|slot)\s*:?\s*(dinner|lunch|[\d:]+\s*(?:am|pm)?)/i
      );
      if (sessionMatch) details.session = sessionMatch[1];

      // Party size
      const paxMatch = body.match(
        /(?:party|pax|guest|people|person)\s*(?:size)?\s*:?\s*(\d+)/i
      );
      if (paxMatch) details.partySize = parseInt(paxMatch[1], 10);

      return details;
    });
  } catch {
    return {};
  }
}

// --- Claude-in-Chrome Activation ---

/**
 * Approach A: Use Chrome DevTools Protocol (CDP) to activate Claude extension.
 * Connects to Chrome's debugging port to trigger the extension.
 */
async function activateViaCDP(
  page: Page,
  prompt: string,
  extensionId?: string
): Promise<boolean> {
  log.info('Attempting CDP activation...');

  if (!extensionId) {
    log.warn('No extension ID — CDP activation requires CLAUDE_CHROME_EXTENSION_ID');
    return false;
  }

  try {
    // Get the CDP session from the page
    const client = await page.createCDPSession();

    // Try to trigger the extension via Chrome extension messaging
    // This sends a message to the Claude extension's background script
    await client.send('Runtime.evaluate', {
      expression: `
        (async () => {
          try {
            // Attempt to communicate with Claude extension via window messaging
            window.postMessage({
              type: 'CLAUDE_CHROME_ACTIVATE',
              prompt: ${JSON.stringify(prompt)},
              source: 'rembayung-autobook'
            }, '*');
            return true;
          } catch (e) {
            return false;
          }
        })()
      `,
      awaitPromise: true,
    });

    await client.detach();
    log.info('CDP message sent to Claude extension');
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`CDP activation failed: ${msg}`);
    return false;
  }
}

/**
 * Approach B: Use macOS AppleScript to interact with Chrome UI.
 * Opens Claude sidebar and types the prompt via keyboard simulation.
 */
async function activateViaAppleScript(prompt: string): Promise<boolean> {
  log.info('Attempting AppleScript activation...');

  try {
    // Step 1: Bring Chrome to front
    execSync(`osascript -e 'tell application "Google Chrome" to activate'`);
    await sleep(500);

    // Step 2: Open Claude extension sidebar via keyboard shortcut
    // Common shortcut for Claude-in-Chrome: Cmd+Shift+E or via extension icon
    // Try multiple approaches
    const shortcuts = [
      // Try Cmd+Shift+E (common extension shortcut)
      `osascript -e 'tell application "System Events" to keystroke "e" using {command down, shift down}'`,
    ];

    let activated = false;
    for (const shortcut of shortcuts) {
      try {
        execSync(shortcut);
        await sleep(1_500);
        activated = true;
        break;
      } catch {
        continue;
      }
    }

    if (!activated) {
      log.warn('Could not open Claude sidebar via keyboard shortcuts');
      return false;
    }

    // Step 3: Type the prompt
    // Use pbcopy + paste for reliability with special characters
    const escapedPrompt = prompt.replace(/'/g, "'\\''");
    execSync(`echo '${escapedPrompt}' | pbcopy`);
    await sleep(200);

    // Paste via Cmd+V
    execSync(
      `osascript -e 'tell application "System Events" to keystroke "v" using {command down}'`
    );
    await sleep(500);

    // Step 4: Submit via Enter
    execSync(
      `osascript -e 'tell application "System Events" to keystroke return'`
    );

    log.info('AppleScript activation: prompt submitted');
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`AppleScript activation failed: ${msg}`);
    return false;
  }
}

// --- Main Execution ---

/**
 * Execute Layer 1: Claude-in-Chrome booking attempt.
 *
 * Tries to activate the Claude-in-Chrome extension with a pre-written booking prompt,
 * then monitors the page for booking completion or failure.
 *
 * @param page - The Puppeteer page already on the Umai widget
 * @param config - Full app config
 * @param timeoutMs - Max time to wait for completion
 */
export async function execute(
  page: Page,
  config: AppConfig,
  timeoutMs: number
): Promise<Layer1Result> {
  const startTime = Date.now();

  try {
    // Load and populate the Claude prompt template
    const prompt = loadClaudePrompt(config.secrets);
    log.info('Claude prompt prepared');

    // Try activation approaches in order
    let activated = false;

    // Approach A: CDP
    activated = await activateViaCDP(
      page,
      prompt,
      config.secrets.claudeExtensionId
    );

    // Approach B: AppleScript (macOS only)
    if (!activated) {
      activated = await activateViaAppleScript(prompt);
    }

    if (!activated) {
      log.error('All Claude activation approaches failed');
      return {
        success: false,
        reason: 'Could not activate Claude-in-Chrome extension',
      };
    }

    log.info('Claude activated — monitoring for completion...');
    await captureScreenshot(page, 'layer1-activated');
    await sleep(ACTIVATION_SETTLE_DELAY);

    // Poll for outcome
    while (Date.now() - startTime < timeoutMs) {
      const outcome = await detectOutcome(page);
      const elapsed = Math.round((Date.now() - startTime) / 1000);

      switch (outcome.status) {
        case 'success': {
          log.info(`Booking detected via Claude! (${elapsed}s) — ${outcome.detail}`);
          const details = await extractBookingDetails(page);
          const screenshotPath = await captureScreenshot(page, 'layer1-success');
          return {
            success: true,
            details,
            screenshotPath,
          };
        }

        case 'failure': {
          log.warn(`Claude booking failed (${elapsed}s): ${outcome.detail}`);
          const screenshotPath = await captureScreenshot(page, 'layer1-failed');

          // If sold out, return immediately — no point trying Layer 2
          if (
            outcome.detail?.includes('sold out') ||
            outcome.detail?.includes('fully booked')
          ) {
            return {
              success: false,
              reason: 'SOLD_OUT',
              screenshotPath,
            };
          }

          return {
            success: false,
            reason: outcome.detail ?? 'Claude booking failed',
            screenshotPath,
          };
        }

        case 'pending':
          // Log progress every 10 seconds
          if (elapsed > 0 && elapsed % 10 === 0) {
            log.info(`Still waiting for Claude... (${elapsed}s elapsed)`);
          }
          break;
      }

      await sleep(POLL_INTERVAL);
    }

    // Timeout
    const elapsed = Math.round((Date.now() - startTime) / 1000);
    log.warn(`Layer 1 timed out after ${elapsed}s`);
    const screenshotPath = await captureScreenshot(page, 'layer1-timeout');

    return {
      success: false,
      reason: `Timed out after ${elapsed}s`,
      screenshotPath,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`Layer 1 error: ${msg}`);

    let screenshotPath: string | undefined;
    try {
      screenshotPath = await captureScreenshot(page, 'layer1-error');
    } catch {
      // Ignore screenshot failure
    }

    return {
      success: false,
      reason: msg,
      screenshotPath,
    };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
