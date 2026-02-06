import type { Page, Frame } from 'puppeteer';
import { createLogger } from './logger';

const log = createLogger('payment');

// --- Types ---

export interface PaymentDetails {
  cardNumber?: string;
  cardExpiry?: string;
  cardCvv?: string;
  cardName?: string;
  gpayCardSuffix?: string; // e.g. "4215" — to identify the GPay button
}

export type PaymentResult =
  | { success: true }
  | { success: false; reason: string };

// --- Constants ---

const TYPING_DELAY = 80;
const PAYMENT_LOAD_TIMEOUT = 10_000;
const PAYMENT_PROCESS_TIMEOUT = 30_000;

// ============================================================
// STRATEGY 1: Google Pay (Primary — fastest, one click)
// ============================================================

/**
 * Try to pay via the Google Pay quick-pay button.
 * UMAI shows a GPay button with the saved card suffix (e.g. "•••• 4215").
 * This is a single click — no form filling required.
 */
async function tryGooglePay(
  page: Page,
  cardSuffix?: string
): Promise<boolean> {
  log.info('Attempting Google Pay quick-pay...');

  try {
    const clicked = await page.evaluate((suffix) => {
      // Find all buttons/elements that look like GPay
      const candidates = Array.from(
        document.querySelectorAll('button, [role="button"], a, div[class*="pay"]')
      );

      for (const el of candidates) {
        const text = el.textContent?.toLowerCase() ?? '';
        const ariaLabel = el.getAttribute('aria-label')?.toLowerCase() ?? '';

        // Match GPay button: contains "pay" and optionally the card suffix
        const isGPay =
          (text.includes('g pay') ||
           text.includes('gpay') ||
           text.includes('google pay') ||
           ariaLabel.includes('google pay'));

        if (isGPay) {
          // If we have a card suffix, verify it matches
          if (suffix && !text.includes(suffix)) continue;

          (el as HTMLElement).click();
          return true;
        }
      }

      return false;
    }, cardSuffix);

    if (clicked) {
      log.info(`GPay button clicked${cardSuffix ? ` (card ****${cardSuffix})` : ''}`);
      return true;
    }

    log.debug('GPay button not found on page');
    return false;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.debug(`GPay attempt failed: ${msg}`);
    return false;
  }
}

// ============================================================
// STRATEGY 2: Stripe Card Entry (Fallback)
// ============================================================

async function findStripeFrames(page: Page): Promise<Frame[]> {
  return page.frames().filter((frame) => {
    const url = frame.url();
    return url.includes('js.stripe.com') || url.includes('stripe.com');
  });
}

async function waitForStripe(page: Page): Promise<Frame[]> {
  log.info('Waiting for Stripe payment form...');
  const startTime = Date.now();

  while (Date.now() - startTime < PAYMENT_LOAD_TIMEOUT) {
    const frames = await findStripeFrames(page);
    if (frames.length > 0) {
      log.info(`Found ${frames.length} Stripe iframe(s)`);
      return frames;
    }
    await sleep(500);
  }

  throw new Error('Stripe payment form not found within timeout');
}

async function findFrameWithInput(
  frames: Frame[],
  inputName: string
): Promise<Frame | null> {
  for (const frame of frames) {
    try {
      const hasInput = await frame.evaluate((name) => {
        return !!document.querySelector(`input[name="${name}"]`);
      }, inputName);
      if (hasInput) return frame;
    } catch {
      // Frame might be detached
    }
  }
  return null;
}

async function typeInFrame(
  frame: Frame,
  selector: string,
  value: string,
  fieldLabel: string
): Promise<void> {
  try {
    await frame.waitForSelector(selector, { timeout: 5000 });
    await frame.click(selector);
    await sleep(100);
    await frame.type(selector, value, { delay: TYPING_DELAY });
    log.debug(`Filled ${fieldLabel}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to fill ${fieldLabel}: ${msg}`);
  }
}

async function fillStripeElements(
  frames: Frame[],
  payment: PaymentDetails
): Promise<void> {
  log.info('Filling Stripe Elements (separate iframes)');

  if (!payment.cardNumber || !payment.cardExpiry || !payment.cardCvv) {
    throw new Error('Card details required for Stripe fallback but not provided');
  }

  const cardFrame = await findFrameWithInput(frames, 'cardnumber');
  if (!cardFrame) throw new Error('Card number iframe not found');
  await typeInFrame(cardFrame, 'input[name="cardnumber"]', payment.cardNumber, 'card number');

  const expiryFrame = await findFrameWithInput(frames, 'exp-date');
  if (!expiryFrame) throw new Error('Expiry iframe not found');
  await typeInFrame(expiryFrame, 'input[name="exp-date"]', payment.cardExpiry, 'expiry');

  const cvcFrame = await findFrameWithInput(frames, 'cvc');
  if (!cvcFrame) throw new Error('CVC iframe not found');
  await typeInFrame(cvcFrame, 'input[name="cvc"]', payment.cardCvv, 'CVC');
}

async function fillStripeSingleFrame(
  frame: Frame,
  payment: PaymentDetails
): Promise<void> {
  log.info('Filling single Stripe iframe');

  if (!payment.cardNumber || !payment.cardExpiry || !payment.cardCvv) {
    throw new Error('Card details required for Stripe fallback but not provided');
  }

  await typeInFrame(frame, 'input[name="cardnumber"]', payment.cardNumber, 'card number');
  await typeInFrame(frame, 'input[name="exp-date"]', payment.cardExpiry, 'expiry');
  await typeInFrame(frame, 'input[name="cvc"]', payment.cardCvv, 'CVC');

  // Optional cardholder name
  if (payment.cardName) {
    try {
      const hasName = await frame.evaluate(() => {
        return !!(
          document.querySelector('input[name="name"]') ||
          document.querySelector('input[autocomplete="cc-name"]')
        );
      });
      if (hasName) {
        const nameSelector = (await frame.$('input[name="name"]'))
          ? 'input[name="name"]'
          : 'input[autocomplete="cc-name"]';
        await typeInFrame(frame, nameSelector, payment.cardName, 'cardholder name');
      }
    } catch {
      log.debug('No cardholder name field — skipping');
    }
  }
}

async function fillStripeCard(page: Page, payment: PaymentDetails): Promise<void> {
  // First need to click the "Card" payment option to expand it
  log.info('Selecting Card payment option...');
  const cardOptionClicked = await page.evaluate(() => {
    const options = Array.from(
      document.querySelectorAll('button, [role="button"], div, li, a')
    );
    for (const el of options) {
      const text = el.textContent?.trim().toLowerCase() ?? '';
      if (text === 'card' || text === 'credit card' || text === 'debit card') {
        (el as HTMLElement).click();
        return true;
      }
    }
    return false;
  });

  if (!cardOptionClicked) {
    log.debug('Could not find Card option — Stripe may already be visible');
  }

  await sleep(1500);

  const stripeFrames = await waitForStripe(page);

  if (stripeFrames.length >= 3) {
    await fillStripeElements(stripeFrames, payment);
  } else if (stripeFrames.length >= 1) {
    await fillStripeSingleFrame(stripeFrames[0], payment);
  } else {
    throw new Error('No Stripe iframes found');
  }
}

// ============================================================
// CONFIRM RESERVATION
// ============================================================

/**
 * Click the "Confirm reservation" button on the UMAI payment page.
 * This is the final submit after selecting a payment method.
 */
async function clickConfirmReservation(page: Page): Promise<void> {
  log.info('Clicking "Confirm reservation" button...');

  const clicked = await page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll('button, [role="button"]'));
    for (const btn of buttons) {
      const text = btn.textContent?.trim().toLowerCase() ?? '';
      if (
        text.includes('confirm reservation') ||
        text.includes('confirm booking') ||
        text === 'confirm'
      ) {
        (btn as HTMLElement).click();
        return true;
      }
    }

    // Fallback: try submit button
    const submit = document.querySelector('button[type="submit"]');
    if (submit) {
      (submit as HTMLElement).click();
      return true;
    }

    return false;
  });

  if (!clicked) {
    throw new Error('"Confirm reservation" button not found');
  }

  log.info('Confirm reservation clicked');
}

// ============================================================
// RESULT DETECTION
// ============================================================

async function waitForPaymentResult(page: Page): Promise<PaymentResult> {
  log.info('Waiting for payment result...');
  const startTime = Date.now();

  while (Date.now() - startTime < PAYMENT_PROCESS_TIMEOUT) {
    try {
      const result = await page.evaluate(() => {
        const body = document.body?.innerText?.toLowerCase() ?? '';
        const html = document.body?.innerHTML?.toLowerCase() ?? '';

        // Success indicators
        const successPatterns = [
          'booking confirmed',
          'reservation confirmed',
          'thank you',
          'confirmation',
          'booking reference',
          'successfully booked',
          'payment successful',
        ];
        for (const pattern of successPatterns) {
          if (body.includes(pattern)) {
            return { success: true as const, pattern };
          }
        }

        // Error indicators
        const errorPatterns = [
          'payment failed',
          'card declined',
          'insufficient funds',
          'transaction failed',
          'payment error',
          'could not process',
          'card was declined',
          'expired card',
        ];
        for (const pattern of errorPatterns) {
          if (body.includes(pattern)) {
            return { success: false as const, reason: pattern };
          }
        }

        // 3DS / OTP redirect
        if (
          html.includes('3d-secure') ||
          html.includes('3ds') ||
          html.includes('authentication required')
        ) {
          return {
            success: false as const,
            reason: '3DS authentication required — manual intervention needed',
          };
        }

        return null;
      });

      if (result) {
        if (result.success) {
          log.info(`Payment succeeded (detected: "${result.pattern}")`);
          return { success: true };
        } else {
          log.error(`Payment failed: ${result.reason}`);
          return { success: false, reason: result.reason };
        }
      }
    } catch {
      // Page may be navigating
    }

    await sleep(500);
  }

  return { success: false, reason: 'Payment processing timed out' };
}

// ============================================================
// PUBLIC API
// ============================================================

/**
 * Handle the UMAI payment flow.
 *
 * Strategy order:
 *   1. Google Pay quick-click (fastest — one click, no form filling)
 *   2. Stripe card entry (fallback — fills iframe fields)
 *
 * After payment method is selected, clicks "Confirm reservation".
 *
 * IMPORTANT: ZERO retries on payment to prevent double charges.
 */
export async function handlePayment(
  page: Page,
  payment: PaymentDetails,
  dryRun: boolean = false
): Promise<PaymentResult> {
  try {
    // Wait for payment modal to fully load
    await sleep(1500);

    let paymentSelected = false;

    // Strategy 1: GPay quick-click
    paymentSelected = await tryGooglePay(page, payment.gpayCardSuffix);

    // Strategy 2: Stripe card entry (only if GPay failed and card details provided)
    if (!paymentSelected && payment.cardNumber) {
      log.info('GPay not available — falling back to Card entry');
      await fillStripeCard(page, payment);
      paymentSelected = true;
    }

    if (!paymentSelected) {
      return {
        success: false,
        reason: 'No payment method available (GPay not found, no card details provided)',
      };
    }

    await sleep(500);

    if (dryRun) {
      log.info('DRY RUN — skipping Confirm reservation click');
      return { success: true };
    }

    // Click "Confirm reservation"
    await clickConfirmReservation(page);

    // Wait for result
    return await waitForPaymentResult(page);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`Payment handling failed: ${msg}`);
    return { success: false, reason: msg };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
