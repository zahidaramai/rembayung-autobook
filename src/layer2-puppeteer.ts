import puppeteer from 'puppeteer-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import type { Page, Browser } from 'puppeteer';
import { createLogger } from './logger';
import { SELECTORS } from './utils/selectors';
import { handlePayment } from './payment-handler';
import { checkQueueStatus, waitForQueueRelease } from './cf-monitor';
import { captureScreenshot } from './screenshot';
import type { AppConfig } from './utils/config';

puppeteer.use(StealthPlugin());

const log = createLogger('layer2-puppeteer');

// --- Types ---

export interface Layer2Result {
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

const ELEMENT_TIMEOUT = 8_000;
const NAV_TIMEOUT = 15_000;

// --- Helpers ---

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForSelector(
  page: Page,
  selector: string,
  label: string,
  timeout = ELEMENT_TIMEOUT
): Promise<void> {
  try {
    await page.waitForSelector(selector, { timeout });
  } catch {
    throw new Error(`${label} not found: ${selector}`);
  }
}

async function checkSoldOut(page: Page): Promise<boolean> {
  try {
    const text = await page.evaluate(
      () => document.body?.innerText?.toLowerCase() ?? ''
    );
    return (
      text.includes('sold out') ||
      text.includes('fully booked') ||
      text.includes('no availability')
    );
  } catch {
    return false;
  }
}

// --- Booking Steps ---

/**
 * Step 1: Navigate to UMAI widget and handle CF queue + landing page.
 */
async function navigateAndWait(
  page: Page,
  config: AppConfig
): Promise<void> {
  const { baseUrl } = config.preferences.target;
  const { preferred: partySize } = config.preferences.preferences.partySize;

  // Navigate with party_size pre-set via URL param
  const url = `${baseUrl}?party_size=${partySize}`;
  log.info(`Navigating to ${url}`);
  await page.goto(url, { waitUntil: 'networkidle2', timeout: NAV_TIMEOUT });

  // Check for CF queue
  const status = await checkQueueStatus(page);
  if (status.state === 'waiting') {
    log.info('In CF queue — waiting for release...');
    const released = await waitForQueueRelease(page, {
      timeout: 10 * 60 * 1000,
      pollInterval: 500,
    });
    if (released.state !== 'released') {
      throw new Error(`Queue did not release: ${released.state}`);
    }
  } else if (status.state === 'fully_booked') {
    throw new Error('SOLD_OUT');
  } else if (status.state === 'captcha_detected') {
    throw new Error('CAPTCHA detected — cannot proceed');
  } else if (status.state === 'error') {
    throw new Error(`Page error: ${status.reason}`);
  }

  // Click "Make a Reservation" button
  // On restaurants.umai.io: #make-reservation button opens ReactModal overlay
  // On reservation.umai.io: standalone button opens widget inline
  log.info('Clicking "Make a Reservation"...');
  await page.evaluate(() => {
    // Try restaurant page button first (id-based)
    const idBtn = document.getElementById('make-reservation');
    if (idBtn) { idBtn.click(); return; }

    // Fallback: find by text
    const buttons = Array.from(document.querySelectorAll('button, a'));
    for (const btn of buttons) {
      const text = btn.textContent?.toLowerCase() ?? '';
      if (text.includes('make a reservation') || text.includes('reserve')) {
        (btn as HTMLElement).click();
        return;
      }
    }
  });

  await sleep(2000);

  // Wait for the date strip to appear (confirms widget is loaded)
  await waitForSelector(page, SELECTORS.DATE_STRIP_BTN, 'date strip');
  log.info('Widget loaded — date picker visible');
}

/**
 * Step 2: Select the best available date.
 *
 * UMAI date strip uses .um-upcoming-days--btn with aria-labels:
 *   "7th February 2026"         → available
 *   "Fully booked. 6th February 2026" → unavailable
 *   "Closed. 9th February 2026" → closed
 *   "Selected. 7th February 2026" → currently selected
 */
async function selectDate(
  page: Page,
  config: AppConfig
): Promise<string> {
  log.info('Selecting date...');
  const { preferWeekends, excludeDays } = config.preferences.preferences.dates;

  const dateResult = await page.evaluate(
    (prefs) => {
      const dateBtns = Array.from(
        document.querySelectorAll('.um-upcoming-days--btn')
      ).filter(btn => !btn.classList.contains('um-upcoming-days--btn--calendar'));

      const available: Array<{
        ariaLabel: string;
        dayNum: string;
        dayOfWeek: number;
        index: number;
        isWeekend: boolean;
      }> = [];

      dateBtns.forEach((btn, index) => {
        const aria = btn.getAttribute('aria-label') ?? '';

        // Skip unavailable, closed, and already-selected dates
        if (
          btn.classList.contains('um-unavailable') ||
          btn.classList.contains('um-closed')
        ) return;

        // Extract the date text from aria-label
        // Format: "7th February 2026" or "Selected. 7th February 2026"
        const dateText = aria.replace('Selected. ', '');
        if (!dateText) return;

        // Parse day of week from parent column header
        const parentRow = btn.closest('.um-filters__date') ?? btn.parentElement;
        const headerCells = parentRow?.querySelectorAll('.um-upcoming-days--header, div');

        // Try to parse the actual date from aria-label
        const dateMatch = dateText.match(/(\d+)\w*\s+(\w+)\s+(\d{4})/);
        if (!dateMatch) return;

        const [, day, monthStr, year] = dateMatch;
        const months: Record<string, number> = {
          January: 0, February: 1, March: 2, April: 3, May: 4, June: 5,
          July: 6, August: 7, September: 8, October: 9, November: 10, December: 11
        };
        const monthNum = months[monthStr];
        if (monthNum === undefined) return;

        const dateObj = new Date(Number(year), monthNum, Number(day));
        const dayOfWeek = dateObj.getDay(); // 0=Sun, 6=Sat
        const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;

        // Check excludeDays
        const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
        if (prefs.excludeDays.includes(dayNames[dayOfWeek])) return;

        available.push({
          ariaLabel: dateText,
          dayNum: btn.textContent?.trim() ?? '',
          dayOfWeek,
          index,
          isWeekend,
        });
      });

      // Sort: weekends first (if preferred), then earliest (by index = left to right)
      if (prefs.preferWeekends) {
        available.sort((a, b) => {
          if (a.isWeekend && !b.isWeekend) return -1;
          if (!a.isWeekend && b.isWeekend) return 1;
          return a.index - b.index;
        });
      }

      return available.length > 0 ? available[0] : null;
    },
    { preferWeekends, excludeDays }
  );

  if (!dateResult) {
    if (await checkSoldOut(page)) throw new Error('SOLD_OUT');
    throw new Error('No available dates found');
  }

  log.info(`Selected date: ${dateResult.ariaLabel} (weekend: ${dateResult.isWeekend})`);

  // Click the selected date button
  const clicked = await page.evaluate((targetIndex: number) => {
    const btns = Array.from(
      document.querySelectorAll('.um-upcoming-days--btn')
    ).filter(b => !b.classList.contains('um-upcoming-days--btn--calendar'));
    if (btns[targetIndex]) {
      (btns[targetIndex] as HTMLElement).click();
      return true;
    }
    return false;
  }, dateResult.index);

  if (!clicked) throw new Error('Failed to click date button');
  await sleep(1500);

  return dateResult.ariaLabel;
}

/**
 * Step 3: Select a time slot.
 *
 * UMAI time slots are in section.um-availability with h3 header ("Dinner", "Lunch", "All Day").
 * Each slot: .um-timeslot > button.um-timeslot__button#timeslot-{session}-{index}
 * After clicking, a table type popover may appear (.um-location-popover).
 */
async function selectTimeSlot(
  page: Page,
  config: AppConfig
): Promise<string> {
  log.info('Selecting time slot...');
  const { preferred, fallback } = config.preferences.preferences.session;

  // Wait for time slots to appear
  await waitForSelector(page, SELECTORS.TIME_SLOT_BTN, 'time slot buttons');

  const session = await page.evaluate(
    (prefs) => {
      // Find all availability sections
      const sections = Array.from(document.querySelectorAll('section.um-availability'));

      // Try to find preferred session section (e.g. "Dinner")
      let targetSection: Element | null = null;
      let fallbackSection: Element | null = null;

      for (const section of sections) {
        const header = section.querySelector('h3.um-availability__header');
        const headerText = header?.textContent?.toLowerCase() ?? '';
        const ariaLabel = section.getAttribute('aria-label')?.toLowerCase() ?? '';

        if (headerText.includes(prefs.preferred) || ariaLabel.includes(prefs.preferred)) {
          targetSection = section;
        } else if (headerText.includes(prefs.fallback) || ariaLabel.includes(prefs.fallback)) {
          fallbackSection = section;
        }
      }

      // Use preferred section, fallback section, or first available section
      const section = targetSection ?? fallbackSection ?? sections[0];
      if (!section) return null;

      // Get the session name
      const sectionHeader = section.querySelector('h3.um-availability__header')?.textContent?.trim() ?? 'Unknown';

      // Find enabled time slot buttons in this section
      const slots = Array.from(section.querySelectorAll('.um-timeslot__button'))
        .filter(btn => !(btn as HTMLButtonElement).disabled);

      if (slots.length === 0) return null;

      // For dinner: prefer slots >= 6:00 PM; for lunch: prefer < 3:00 PM
      // For "all day": pick a dinner-time slot if preferred = dinner
      let bestSlot: Element | null = null;

      if (prefs.preferred === 'dinner') {
        // Pick the first slot at or after 6:00 PM
        for (const slot of slots) {
          const timeText = slot.textContent?.trim() ?? '';
          const pmMatch = timeText.match(/(\d+):(\d+)\s*PM/i);
          if (pmMatch) {
            const hour = Number(pmMatch[1]);
            if (hour >= 6 || hour === 12) { // 6 PM or later (or 12 PM noon)
              bestSlot = slot;
              break;
            }
          }
        }
      } else if (prefs.preferred === 'lunch') {
        // Pick the first slot between 11 AM and 3 PM
        for (const slot of slots) {
          const timeText = slot.textContent?.trim() ?? '';
          const amMatch = timeText.match(/(\d+):(\d+)\s*AM/i);
          const pmMatch = timeText.match(/(\d+):(\d+)\s*PM/i);
          if (amMatch && Number(amMatch[1]) >= 11) { bestSlot = slot; break; }
          if (pmMatch && (Number(pmMatch[1]) === 12 || Number(pmMatch[1]) <= 2)) { bestSlot = slot; break; }
        }
      }

      // Fallback: just pick the first available slot
      if (!bestSlot) bestSlot = slots[0];

      const timeText = bestSlot.textContent?.trim() ?? '';
      (bestSlot as HTMLElement).click();

      return `${sectionHeader}: ${timeText}`;
    },
    { preferred, fallback }
  );

  if (!session) {
    if (await checkSoldOut(page)) throw new Error('SOLD_OUT');
    throw new Error('No time slots available');
  }

  log.info(`Selected time slot: ${session}`);
  await sleep(1000);

  // Handle table type popover if it appears
  await handleTableTypePopover(page);

  return session;
}

/**
 * Step 3b: Handle the table type popover that appears after clicking a time slot.
 * Clicks the first enabled option (e.g. "Normal Table").
 */
async function handleTableTypePopover(page: Page): Promise<void> {
  await sleep(500);

  const popoverHandled = await page.evaluate(() => {
    const popoverBtns = Array.from(
      document.querySelectorAll('.um-location-popover__button')
    );

    if (popoverBtns.length === 0) return 'no_popover';

    // Click the first enabled button (usually "Normal Table")
    for (const btn of popoverBtns) {
      if (!(btn as HTMLButtonElement).disabled) {
        (btn as HTMLElement).click();
        return 'clicked: ' + (btn.textContent?.trim() ?? '');
      }
    }

    return 'all_disabled';
  });

  if (popoverHandled === 'no_popover') {
    log.debug('No table type popover — proceeding');
  } else if (popoverHandled === 'all_disabled') {
    throw new Error('All table type options are disabled');
  } else {
    log.info(`Table type: ${popoverHandled}`);
  }

  await sleep(1500);
}

/**
 * Step 4: Fill personal details (contact form).
 *
 * UMAI form fields:
 *   #um-field--first-name  (name=firstName)
 *   #um-field--last-name   (name=lastName)
 *   #um-field--phone-number (name=phone)
 *   #um-field--email        (name=email)
 *   #um-field-checkbox      (terms)
 *   #ums-proceed-to-add-payment-details-button
 */
async function fillPersonalDetails(
  page: Page,
  config: AppConfig
): Promise<void> {
  log.info('Filling contact details...');
  const { bookingFirstName, bookingLastName, bookingPhone, bookingEmail } = config.secrets;

  // Wait for the contact form to load
  await waitForSelector(page, SELECTORS.FIRST_NAME_INPUT, 'first name input');

  // Clear and type each field
  await clearAndType(page, SELECTORS.FIRST_NAME_INPUT, bookingFirstName, 'first name');
  await clearAndType(page, SELECTORS.LAST_NAME_INPUT, bookingLastName, 'last name');
  await clearAndType(page, SELECTORS.PHONE_INPUT, bookingPhone, 'phone');
  await clearAndType(page, SELECTORS.EMAIL_INPUT, bookingEmail, 'email');

  // Check the terms checkbox
  const termsChecked = await page.evaluate((sel) => {
    const checkbox = document.querySelector(sel) as HTMLInputElement;
    if (checkbox && !checkbox.checked) {
      checkbox.click();
      return true;
    }
    return checkbox?.checked ?? false;
  }, SELECTORS.TERMS_CHECKBOX);

  if (!termsChecked) {
    log.warn('Terms checkbox may not be checked — proceeding anyway');
  }

  log.info('Contact details filled');
  await sleep(500);

  // Click "Proceed to add payment details"
  log.info('Clicking "Proceed to add payment details"...');
  await waitForSelector(page, SELECTORS.PROCEED_BTN, 'proceed button');
  await page.click(SELECTORS.PROCEED_BTN);
  await sleep(2000);
}

/**
 * Clear existing value and type new value into an input.
 */
async function clearAndType(
  page: Page,
  selector: string,
  value: string,
  label: string
): Promise<void> {
  try {
    await page.click(selector, { clickCount: 3 }); // Select all
    await page.keyboard.press('Backspace');
    await page.type(selector, value, { delay: 30 });
    log.debug(`Filled ${label}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to fill ${label}: ${msg}`);
  }
}

/**
 * Step 6: Extract booking reference from confirmation page.
 */
async function extractBookingRef(page: Page): Promise<string | undefined> {
  try {
    return await page.evaluate(() => {
      const body = document.body?.innerText ?? '';
      const patterns = [
        /(?:ref|reference|booking\s*(?:id|number|ref))\s*:?\s*([A-Z0-9-]{5,})/i,
        /(?:confirmation\s*(?:number|code))\s*:?\s*([A-Z0-9-]{5,})/i,
        /(RBY-\d{4}-[A-Z0-9]+)/i,
      ];
      for (const pattern of patterns) {
        const match = body.match(pattern);
        if (match) return match[1];
      }
      return undefined;
    });
  } catch {
    return undefined;
  }
}

// --- Main Execution ---

/**
 * Execute the full Layer 2 Puppeteer booking flow.
 *
 * Flow: Landing → Date → Time Slot → Table Type → Contact Form → Payment → Confirmation
 */
export async function execute(config: AppConfig): Promise<Layer2Result> {
  let browser: Browser | null = null;
  let page: Page | null = null;

  try {
    log.info('Launching Puppeteer with stealth plugin');
    browser = await puppeteer.launch({
      headless: false,
      defaultViewport: { width: 1280, height: 900 },
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-blink-features=AutomationControlled',
        '--window-size=1280,900',
      ],
    });

    page = await browser.newPage();
    await page.setUserAgent(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36'
    );

    // Step 1: Navigate + CF queue + landing page
    await navigateAndWait(page, config);
    await captureScreenshot(page, 'layer2-widget-loaded');

    if (await checkSoldOut(page)) {
      const screenshotPath = await captureScreenshot(page, 'layer2-sold-out');
      return { success: false, reason: 'SOLD_OUT', screenshotPath };
    }

    // Step 2: Select date
    const selectedDate = await selectDate(page, config);
    await captureScreenshot(page, 'layer2-date-selected');

    // Step 3: Select time slot + table type
    const selectedSession = await selectTimeSlot(page, config);
    await captureScreenshot(page, 'layer2-session-selected');

    const partySize = config.preferences.preferences.partySize.preferred;

    // Step 4: Fill contact details + proceed to payment
    await fillPersonalDetails(page, config);
    await captureScreenshot(page, 'layer2-details-filled');

    // Step 5: Payment (GPay first, Card fallback)
    log.info('Starting payment...');
    const paymentResult = await handlePayment(
      page,
      {
        gpayCardSuffix: config.secrets.gpayCardSuffix,
        cardNumber: config.secrets.cardNumber,
        cardExpiry: config.secrets.cardExpiry,
        cardCvv: config.secrets.cardCvv,
        cardName: config.secrets.cardName,
      },
      config.flags.dryRun
    );

    if (!paymentResult.success) {
      const screenshotPath = await captureScreenshot(page, 'layer2-payment-failed');
      return { success: false, reason: paymentResult.reason, screenshotPath };
    }

    // Step 6: Confirmation
    await sleep(2000);
    const bookingRef = await extractBookingRef(page);
    const screenshotPath = await captureScreenshot(page, 'layer2-success');

    log.info(
      `Booking successful! Ref: ${bookingRef ?? 'pending'}, Date: ${selectedDate}, Session: ${selectedSession}`
    );

    return {
      success: true,
      details: {
        date: selectedDate,
        session: selectedSession,
        partySize,
        bookingRef,
      },
      screenshotPath,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`Layer 2 failed: ${msg}`);

    let screenshotPath: string | undefined;
    if (page) {
      screenshotPath = await captureScreenshot(page, 'layer2-error');
    }

    return { success: false, reason: msg, screenshotPath };
  } finally {
    if (browser) {
      try {
        await browser.close();
        log.info('Browser closed');
      } catch {
        log.warn('Failed to close browser gracefully');
      }
    }
  }
}
