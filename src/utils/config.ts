import * as fs from 'fs';
import * as path from 'path';
import dotenv from 'dotenv';

// Load .env from project root
dotenv.config({ path: path.resolve(__dirname, '..', '..', '.env') });

// --- Types ---

export interface BookingPreferences {
  target: {
    restaurantSlug: string;
    baseUrl: string;
  };
  schedule: {
    queueEntryTime: string;
    bookingOpenTime: string;
    timezone: string;
    skipDays: string[];
    hardTimeoutMinutes: number;
  };
  preferences: {
    dates: {
      strategy: string;
      preferWeekends: boolean;
      lookAheadDays: number;
      excludeDays: string[];
    };
    session: {
      preferred: string;
      fallback: string;
    };
    partySize: {
      preferred: number;
      min: number;
      max: number;
    };
  };
  payment: {
    provider: string;
    cardType: string;
    depositPerPax: number;
  };
  failover: {
    layer1TimeoutSeconds: number;
    layer2Enabled: boolean;
    maxRetries: number;
  };
  notifications: {
    telegram: {
      enabled: boolean;
      notifyOn: string[];
    };
  };
}

export interface EnvSecrets {
  bookingFirstName: string;
  bookingLastName: string;
  bookingPhone: string;
  bookingEmail: string;
  // GPay (primary payment — just needs the card suffix to identify the button)
  gpayCardSuffix?: string;
  // Card details (fallback only — optional if GPay is available)
  cardNumber?: string;
  cardExpiry?: string;
  cardCvv?: string;
  cardName?: string;
  telegramBotToken: string;
  telegramChatId: string;
  claudeExtensionId?: string;
}

export interface CLIFlags {
  dryRun: boolean;
  puppeteerOnly: boolean;
  testNotify: boolean;
}

export interface AppConfig {
  preferences: BookingPreferences;
  secrets: EnvSecrets;
  flags: CLIFlags;
}

// --- Validation ---

function requireEnv(key: string): string {
  const value = process.env[key];
  if (!value || value.trim() === '') {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value.trim();
}

function optionalEnv(key: string): string | undefined {
  const value = process.env[key];
  return value && value.trim() !== '' ? value.trim() : undefined;
}

function validatePhone(phone: string): void {
  if (!/^\+60\d{9,10}$/.test(phone)) {
    throw new Error(
      `Invalid Malaysian phone format: ${phone} (expected +60XXXXXXXXX)`
    );
  }
}

function validateEmail(email: string): void {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error(`Invalid email format: ${email}`);
  }
}

function validateCardNumber(num: string): void {
  const digits = num.replace(/\s/g, '');
  if (!/^\d{16}$/.test(digits)) {
    throw new Error('Card number must be 16 digits');
  }
}

function validateCardExpiry(exp: string): void {
  if (!/^\d{2}\/\d{2}$/.test(exp)) {
    throw new Error(`Invalid card expiry format: ${exp} (expected MM/YY)`);
  }
}

function validateCvv(cvv: string): void {
  if (!/^\d{3,4}$/.test(cvv)) {
    throw new Error('CVV must be 3 or 4 digits');
  }
}

// --- Loaders ---

function loadPreferences(): BookingPreferences {
  const configPath = path.resolve(
    __dirname,
    '..',
    '..',
    'config',
    'booking-preferences.json'
  );
  if (!fs.existsSync(configPath)) {
    throw new Error(`Config file not found: ${configPath}`);
  }
  const raw = fs.readFileSync(configPath, 'utf-8');
  return JSON.parse(raw) as BookingPreferences;
}

function loadSecrets(): EnvSecrets {
  const secrets: EnvSecrets = {
    bookingFirstName: requireEnv('BOOKING_FIRST_NAME'),
    bookingLastName: requireEnv('BOOKING_LAST_NAME'),
    bookingPhone: requireEnv('BOOKING_PHONE'),
    bookingEmail: requireEnv('BOOKING_EMAIL'),
    // GPay (primary)
    gpayCardSuffix: optionalEnv('GPAY_CARD_SUFFIX'),
    // Card details (fallback — optional if using GPay)
    cardNumber: optionalEnv('CARD_NUMBER'),
    cardExpiry: optionalEnv('CARD_EXPIRY'),
    cardCvv: optionalEnv('CARD_CVV'),
    cardName: optionalEnv('CARD_NAME'),
    telegramBotToken: requireEnv('TELEGRAM_BOT_TOKEN'),
    telegramChatId: requireEnv('TELEGRAM_CHAT_ID'),
    claudeExtensionId: optionalEnv('CLAUDE_CHROME_EXTENSION_ID'),
  };

  validatePhone(secrets.bookingPhone);
  validateEmail(secrets.bookingEmail);

  // Validate card details only if provided (fallback payment)
  if (secrets.cardNumber) validateCardNumber(secrets.cardNumber);
  if (secrets.cardExpiry) validateCardExpiry(secrets.cardExpiry);
  if (secrets.cardCvv) validateCvv(secrets.cardCvv);

  // Warn if no payment method is configured
  if (!secrets.gpayCardSuffix && !secrets.cardNumber) {
    console.warn(
      '[WARN] Neither GPAY_CARD_SUFFIX nor CARD_NUMBER set — payment will fail'
    );
  }

  return secrets;
}

function parseCLIFlags(): CLIFlags {
  const args = process.argv.slice(2);
  return {
    dryRun: args.includes('--dry-run'),
    puppeteerOnly: args.includes('--puppeteer-only'),
    testNotify: args.includes('--test-notify'),
  };
}

// --- Main Export ---

export function loadConfig(): AppConfig {
  const flags = parseCLIFlags();
  const preferences = loadPreferences();
  const secrets = loadSecrets();

  // Warnings (non-fatal)
  if (
    !flags.puppeteerOnly &&
    !secrets.claudeExtensionId
  ) {
    console.warn(
      '[WARN] CLAUDE_CHROME_EXTENSION_ID not set — Layer 1 may not work'
    );
  }

  return { preferences, secrets, flags };
}

/** Load the Claude prompt template and substitute variables */
export function loadClaudePrompt(secrets: EnvSecrets): string {
  const promptPath = path.resolve(
    __dirname,
    '..',
    '..',
    'config',
    'claude-prompt.txt'
  );
  let prompt = fs.readFileSync(promptPath, 'utf-8');

  const substitutions: Record<string, string> = {
    '{{FIRST_NAME}}': secrets.bookingFirstName,
    '{{LAST_NAME}}': secrets.bookingLastName,
    '{{PHONE}}': secrets.bookingPhone,
    '{{EMAIL}}': secrets.bookingEmail,
    '{{GPAY_CARD_SUFFIX}}': secrets.gpayCardSuffix ?? '',
    '{{CARD_NUMBER}}': secrets.cardNumber ?? '',
    '{{CARD_EXPIRY}}': secrets.cardExpiry ?? '',
    '{{CARD_CVV}}': secrets.cardCvv ?? '',
    '{{CARD_NAME}}': secrets.cardName ?? '',
  };

  for (const [placeholder, value] of Object.entries(substitutions)) {
    prompt = prompt.replaceAll(placeholder, value);
  }

  return prompt;
}
