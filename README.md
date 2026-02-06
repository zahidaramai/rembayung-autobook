# Rembayung Auto-Booking

Fully unattended automation system that books restaurant reservations at **Rembayung** (via [UMAI](https://umai.io)) every night at 9:00 PM MYT. Designed for high-demand restaurants where slots sell out within seconds of opening.

Built with TypeScript, Puppeteer Stealth, and a dual-layer failover architecture to maximize booking success rate.

## Why This Exists

Rembayung releases reservation slots nightly at 9:00 PM. Slots sell out in seconds due to high demand. This system automates the entire booking flow — from queue entry to payment confirmation — with sub-second execution and intelligent failover.

## Features

- **Dual-layer failover** — Browser automation with stealth plugin + adaptive fallback
- **Cloudflare Waiting Room support** — Detects and waits through CF queue automatically
- **Google Pay one-click payment** — Fastest payment method, no form filling
- **Stripe card fallback** — Automatic card entry if GPay is unavailable
- **Smart date selection** — Prefers weekends, excludes configurable days, picks earliest
- **Dinner/Lunch session preference** — Configurable with fallback
- **Telegram notifications** — Success, failure, sold-out, and timeout alerts with screenshots
- **macOS launchd scheduling** — Runs daily at 8:55 PM MYT (5 min before slot release)
- **Process safety** — Lock files, stale process cleanup, signal handling, hard timeout
- **Dry run mode** — Full flow without submitting payment
- **Card number masking** — Sensitive data never appears in logs

## Architecture

```
                    ┌──────────────┐
                    │  Orchestrator │
                    │  (Entry Point)│
                    └──────┬───────┘
                           │
                    ┌──────▼───────┐
                    │  CF Monitor   │──── Queue detection + polling
                    └──────┬───────┘
                           │
              ┌────────────┼────────────┐
              │                         │
     ┌────────▼────────┐     ┌─────────▼─────────┐
     │   Layer 1        │     │   Layer 2           │
     │   (Adaptive)     │────▶│   (Puppeteer        │
     │   30s timeout    │ fail│    Stealth)          │
     │                  │ over│   Deterministic,     │
     └────────┬─────────┘     │   real DOM selectors │
              │               └─────────┬───────────┘
              │                         │
              └────────────┬────────────┘
                           │
                    ┌──────▼───────┐
                    │   Payment     │
                    │   GPay → Card │
                    └──────┬───────┘
                           │
                    ┌──────▼───────┐
                    │  Telegram     │
                    │  Notification │
                    └──────────────┘
```

## Quick Start

### Prerequisites

- **Node.js 20+**
- **macOS** (for launchd scheduling + caffeinate)
- **Chrome** browser
- **Telegram bot** token + chat ID ([create one](https://core.telegram.org/bots#how-do-i-create-a-bot))

### Installation

```bash
git clone https://github.com/zahidaramai/rembayung-autobook.git
cd rembayung-autobook
npm install
```

### Configuration

1. **Copy environment template:**
   ```bash
   cp .env.example .env
   ```

2. **Fill in your credentials** in `.env`:
   ```bash
   # Personal Details (UMAI uses separate first/last name)
   BOOKING_FIRST_NAME=Ahmad
   BOOKING_LAST_NAME=Ibrahim
   BOOKING_PHONE=+60123456789
   BOOKING_EMAIL=ahmad@example.com

   # Google Pay (Primary — fastest, one click)
   GPAY_CARD_SUFFIX=4215

   # Card Details (Fallback — only if GPay unavailable)
   CARD_NUMBER=4111111111111111
   CARD_EXPIRY=12/26
   CARD_CVV=123
   CARD_NAME=Ahmad Ibrahim

   # Telegram Bot
   TELEGRAM_BOT_TOKEN=123456789:ABCDEFgh-IjKlMnOpQrStUvWxYz
   TELEGRAM_CHAT_ID=987654321
   ```

3. **Customize booking preferences** in `config/booking-preferences.json`:
   ```json
   {
     "target": {
       "restaurantSlug": "rembayung",
       "baseUrl": "https://restaurants.umai.io/en/restaurants/rembayung"
     },
     "schedule": {
       "queueEntryTime": "20:55",
       "bookingOpenTime": "21:00",
       "skipDays": ["Friday"],
       "hardTimeoutMinutes": 5
     },
     "preferences": {
       "dates": {
         "preferWeekends": true,
         "excludeDays": ["Friday"]
       },
       "session": {
         "preferred": "dinner",
         "fallback": "lunch"
       },
       "partySize": {
         "preferred": 2,
         "min": 2,
         "max": 4
       }
     }
   }
   ```

### Build & Test

```bash
npm run build            # Compile TypeScript
npm run test-notify      # Verify Telegram works
npm run dry-run          # Full flow without payment submission
```

### Deploy

```bash
# Install as daily macOS LaunchAgent (runs at 8:55 PM MYT)
./scripts/install.sh

# Check it's running
launchctl list | grep rembayung

# Remove when no longer needed
./scripts/uninstall.sh
```

## Usage

### CLI Commands

| Command | Description |
|---------|-------------|
| `npm run build` | Compile TypeScript to `dist/` |
| `npm run start` | **LIVE MODE** — runs booking flow and charges card |
| `npm run dry-run` | Full flow, skips payment confirmation |
| `npm run puppeteer-only` | Skip Layer 1, Puppeteer only |
| `npm run test-notify` | Send test Telegram notification |
| `npm run dev` | Dev mode with hot reload (tsx) |

### CLI Flags

```bash
node dist/orchestrator.js --dry-run           # No payment
node dist/orchestrator.js --puppeteer-only    # Skip Layer 1
node dist/orchestrator.js --test-notify       # Test Telegram
node dist/orchestrator.js --dry-run --puppeteer-only  # Combined
```

## Booking Flow

The system executes this flow in under 10 seconds:

| Step | Action | Selector |
|------|--------|----------|
| 1 | Navigate to UMAI widget | Target URL + `?party_size=2` |
| 2 | Wait through CF queue | Auto-detected and polled |
| 3 | Click "Make a Reservation" | `#make-reservation` |
| 4 | Select best date | `.um-upcoming-days--btn` (weekends first) |
| 5 | Select dinner time slot | `.um-timeslot__button` (6 PM+ preferred) |
| 6 | Select table type | `.um-location-popover__button` ("Normal Table") |
| 7 | Fill contact form | `#um-field--first-name`, `#um-field--last-name`, etc. |
| 8 | Accept terms | `#um-field-checkbox` |
| 9 | Proceed to payment | `#ums-proceed-to-add-payment-details-button` |
| 10 | Pay via GPay / Card | One-click GPay or Stripe card entry |
| 11 | Confirm reservation | "Confirm reservation" button |

### Date Selection Logic

1. Scan all dates in the horizontal strip (`.um-upcoming-days--btn`)
2. Skip dates with `.um-unavailable` (fully booked) or `.um-closed` (restaurant closed)
3. Parse day of week from aria-label (e.g., `"7th February 2026"`)
4. Exclude configured skip days (e.g., Fridays)
5. Sort: **weekends first**, then by position (earliest)
6. Click the best match

### Time Slot Selection

1. Find all `section.um-availability` sections
2. Prefer the section matching configured session (`"Dinner"`, `"Lunch"`, `"All Day"`)
3. Within the section, prefer slots at 6:00 PM or later for dinner
4. Fall back to any available slot

### Payment Strategy

1. **Google Pay** (primary) — Looks for GPay button, optionally matching card suffix. Single click, no form filling.
2. **Stripe Card** (fallback) — Clicks "Card" option, fills Stripe iframe fields (card number, expiry, CVC).
3. **Zero retries** on payment to prevent double charges.

## UMAI Widget Selectors

All selectors verified against the live UMAI widget (`widget.letsumai.com`). These are consistent across all UMAI-powered restaurants.

<details>
<summary>Full Selector Reference</summary>

### Widget Structure
```
.ReactModal__Overlay.um-modal-backdrop    → Modal overlay
#ums-header-close                         → Close button
#ums-header-back                          → Back button
#make-reservation                         → "Make a Reservation" button
```

### Date Strip
```
.um-upcoming-days--btn                    → Date button
.um-upcoming-days--btn.um-active          → Selected date
.um-upcoming-days--btn.um-unavailable     → Fully booked
.um-upcoming-days--btn.um-closed          → Restaurant closed
.um-upcoming-days--btn--calendar          → Calendar icon
#um-reservation-date-picker               → Date picker dropdown
```

### Party Size (React Select)
```
#um-reservation-party-size                → Container
.um-filters__select--pax                  → Wrapper
[id^="react-select-"][id*="-option-"]     → Dropdown options (2-14 people)
```

### Time Slots
```
section.um-availability                   → Section (aria-label="Dinner"/"Lunch"/"All Day")
h3.um-availability__header                → Session header
.um-availability__timeslots               → Container
.um-timeslot                              → Slot wrapper
.um-timeslot__button                      → Clickable button (id: timeslot-{session}-{index})
span.um-timeslot__time                    → Time text
```

### Table Type Popover
```
.um-tooltip-container                     → Container
.um-location-popover                      → Popover
.um-location-popover__button              → Options ("Normal Table", "VIP Room")
```

### Contact Form
```
#um-field--first-name                     → First name (name=firstName)
#um-field--last-name                      → Last name (name=lastName)
#um-field--phone-number                   → Phone (name=phone)
select[name="phoneCountry"]               → Country code
#um-field--email                          → Email (name=email)
#birthday                                 → Birthday (optional)
#um-field--special-request                → Special requests (textarea)
#um-field-checkbox                        → Terms checkbox
#ums-proceed-to-add-payment-details-button → Submit
```

</details>

## Notifications

The system sends Telegram notifications for every outcome:

| Event | Message |
|-------|---------|
| **Success** | Date, session, pax, deposit amount, booking ref, method |
| **Failure** | Layer 1 reason, Layer 2 reason, screenshot attached |
| **Sold Out** | Queue duration |
| **Timeout** | Hard timeout reached, screenshot attached |

Example success notification:
```
━━━━━━━━━━━━━━━━━━━
✅ REMBAYUNG BOOKED!
━━━━━━━━━━━━━━━━━━━
📅 Date: 8th February 2026
🕐 Session: Dinner: 7:00 PM
👥 Pax: 2
💰 Deposit: RM20
🎫 Ref: RBY-2026-ABC123
━━━━━━━━━━━━━━━━━━━
```

## Safety Features

| Feature | Description |
|---------|-------------|
| **Process lock** | PID-based lock file prevents duplicate runs |
| **Stale lock detection** | Removes lock if owning process is dead |
| **Signal handlers** | SIGINT/SIGTERM trigger graceful shutdown with notification |
| **Hard timeout** | 5-minute kill switch from booking open time |
| **caffeinate** | Prevents macOS sleep during booking window |
| **Zero payment retries** | Never retries payment to prevent double charges |
| **Card masking** | Card numbers masked in all log output (`4111****1111`) |
| **Stale process cleanup** | Kills zombie Chromium processes from previous runs |
| **Screenshot on failure** | Every error state captured for debugging |

## Monitoring

```bash
# Watch live logs
tail -f logs/$(date +%Y-%m-%d).log

# Check recent screenshots
ls -la screenshots/

# Check launchd agent status
launchctl list | grep rembayung

# View last run output
cat ~/Library/Logs/com.klcube.rembayung.stdout.log
cat ~/Library/Logs/com.klcube.rembayung.stderr.log
```

## Project Structure

```
.
├── config/
│   ├── booking-preferences.json   # Booking configuration
│   └── claude-prompt.txt          # Layer 1 prompt template
├── scripts/
│   ├── com.klcube.rembayung.plist # launchd agent template
│   ├── install.sh                 # Install daily scheduler
│   ├── dry-run.sh                 # Manual dry run
│   └── uninstall.sh               # Remove scheduler
├── src/
│   ├── orchestrator.ts            # Main entry + lifecycle
│   ├── cf-monitor.ts              # Cloudflare queue detection
│   ├── layer1-claude.ts           # Layer 1 (adaptive)
│   ├── layer2-puppeteer.ts        # Layer 2 (Puppeteer stealth)
│   ├── payment-handler.ts         # GPay + Stripe card payment
│   ├── notifier.ts                # Telegram notifications
│   ├── logger.ts                  # Structured logging
│   ├── screenshot.ts              # Screenshot capture
│   └── utils/
│       ├── config.ts              # Config + env validation
│       ├── selectors.ts           # UMAI DOM selectors
│       └── time.ts                # MYT timezone helpers
├── .env.example                   # Environment template
├── .gitignore
├── package.json
└── tsconfig.json
```

## Adapting for Other UMAI Restaurants

This system works with **any UMAI-powered restaurant**. To adapt:

1. Change `baseUrl` in `config/booking-preferences.json` to your restaurant's UMAI URL
2. Update `restaurantSlug` to match the URL slug
3. Adjust `depositPerPax` to match the restaurant's deposit amount
4. Adjust `skipDays` and session preferences as needed
5. Run `npm run dry-run` to verify the flow works

All UMAI restaurants use the same widget from `widget.letsumai.com` with identical selectors.

## Tech Stack

| Component | Technology |
|-----------|-----------|
| Runtime | Node.js 20+ / TypeScript 5.6 |
| Browser automation | Puppeteer + puppeteer-extra-plugin-stealth |
| Scheduling | macOS launchd |
| Notifications | Telegram Bot API (native https) |
| Timezone | dayjs with MYT (Asia/Kuala_Lumpur) |
| Config | dotenv + JSON preferences |

## License

MIT

## Disclaimer

This tool is for personal use. Use responsibly and in accordance with the restaurant's terms of service. The authors are not responsible for any charges incurred or reservations made. Always verify your booking details after automation completes.
