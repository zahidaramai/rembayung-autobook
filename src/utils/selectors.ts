// DOM selector constants for UMAI reservation widget
// Updated with REAL selectors from Chrome investigation of The Roomah on UMAI
// All um-* classes are from the UMAI widget (widget.letsumai.com)

export const SELECTORS = {
  // Cloudflare Waiting Room
  CF_QUEUE_TEXT: '[class*="waiting"], [id*="cf-wrapper"]',

  // --- Widget Landing Page ---
  // Embedded widget at reservation.umai.io/en/widget/{slug}
  MAKE_RESERVATION_BTN: 'button',  // Only button on the landing page
  // On restaurants.umai.io: button#make-reservation[data-slot="cta-button"]

  // --- Widget Modal / Container ---
  WIDGET_MODAL: '.ReactModal__Overlay.um-modal-backdrop',
  WIDGET_CLOSE_BTN: '#ums-header-close',  // aria-label="Close widget"
  WIDGET_BACK_BTN: '#ums-header-back',

  // --- Date Selection ---
  DATE_PICKER_BTN: '#um-reservation-date-picker',  // class: um-filters__date-button
  DATE_STRIP_BTN: '.um-upcoming-days--btn',  // Individual date buttons in horizontal strip
  // State classes on .um-upcoming-days--btn:
  //   (no extra class) = available
  //   .um-active        = currently selected
  //   .um-unavailable   = fully booked (aria-label starts with "Fully booked.")
  //   .um-closed        = restaurant closed (aria-label starts with "Closed.")
  DATE_AVAILABLE: '.um-upcoming-days--btn:not(.um-unavailable):not(.um-closed):not(.um-active)',
  DATE_ACTIVE: '.um-upcoming-days--btn.um-active',
  DATE_UNAVAILABLE: '.um-upcoming-days--btn.um-unavailable',
  DATE_CLOSED: '.um-upcoming-days--btn.um-closed',
  DATE_CALENDAR_BTN: '.um-upcoming-days--btn--calendar',  // Calendar icon at end of strip

  // --- Party Size (React Select dropdown) ---
  PARTY_SIZE_CONTAINER: '#um-reservation-party-size',  // class: um-filters__select--pax
  PARTY_SIZE_WRAPPER: '.um-filters__select--pax',
  // Options when dropdown is open: [id^="react-select-"][id*="-option-"]
  PARTY_SIZE_OPTION: '[id^="react-select-"][id*="-option-"]',

  // --- Time Slots ---
  TIME_SLOT_SECTION: 'section.um-availability',  // aria-label="All Day" / "Dinner" / "Lunch"
  TIME_SLOT_HEADER: 'h3.um-availability__header',  // "All Day", "Dinner", "Lunch"
  TIME_SLOT_CONTAINER: '.um-availability__timeslots',
  TIME_SLOT_WRAPPER: '.um-timeslot',
  TIME_SLOT_BTN: '.um-timeslot__button',  // id: timeslot-{session}-{index}
  TIME_SLOT_TIME: 'span.um-timeslot__time',
  // IDs follow pattern: timeslot-all-day-0, timeslot-dinner-0, timeslot-lunch-0

  // --- Table Type Popover (appears after clicking time slot) ---
  TABLE_TYPE_CONTAINER: '.um-tooltip-container',
  TABLE_TYPE_POPOVER: '.um-location-popover',
  TABLE_TYPE_BTN: '.um-location-popover__button',  // "Normal Table", "VIP Room", etc.

  // --- Contact Details Form (Reservation details page) ---
  FIRST_NAME_INPUT: '#um-field--first-name',  // name="firstName"
  LAST_NAME_INPUT: '#um-field--last-name',    // name="lastName"
  PHONE_INPUT: '#um-field--phone-number',     // name="phone", type="tel"
  PHONE_COUNTRY: 'select[name="phoneCountry"]',
  EMAIL_INPUT: '#um-field--email',            // name="email"
  BIRTHDAY_INPUT: '#birthday',               // name="birthday"
  SPECIAL_REQUEST: '#um-field--special-request',  // name="notes", textarea
  TERMS_CHECKBOX: '#um-field-checkbox',       // name="terms", checkbox
  PROCEED_BTN: '#ums-proceed-to-add-payment-details-button',  // class: ums-footer__button

  // --- Payment (UMAI payment modal) ---

  // Google Pay quick-pay button (primary — fastest)
  GPAY_BTN: 'button:has-text("G Pay"), button:has-text("GPay"), [aria-label*="Google Pay"]',

  // "Pay with Link" (Stripe Link)
  LINK_PAY_BTN: 'button:has-text("Pay with"), button:has-text("link")',

  // "Card" option (expands to Stripe iframe)
  CARD_OPTION: 'button:has-text("Card"), div:has-text("Card")',

  // FPX option
  FPX_OPTION: 'button:has-text("FPX"), div:has-text("FPX")',

  // "Confirm reservation" button (final submit after payment selection)
  CONFIRM_RESERVATION_BTN:
    'button:has-text("Confirm reservation"), button:has-text("Confirm booking"), button[type="submit"]',

  // Stripe payment (inside iframe — fallback only)
  STRIPE_IFRAME: 'iframe[name*="stripe"], iframe[src*="stripe"]',
  STRIPE_CARD_NUMBER: 'input[name="cardnumber"]',
  STRIPE_EXPIRY: 'input[name="exp-date"]',
  STRIPE_CVV: 'input[name="cvc"]',
  STRIPE_NAME: 'input[name="name"], input[placeholder*="name on card"]',

  // --- Confirmation ---
  CONFIRMATION_TEXT:
    '[class*="confirm"], [class*="success"], [class*="booking-ref"]',

  // --- Error / Sold Out ---
  SOLD_OUT_TEXT:
    ':has-text("sold out"), :has-text("fully booked"), :has-text("no availability")',
  ERROR_TEXT: '[class*="error"], [class*="alert-danger"]',
} as const;
