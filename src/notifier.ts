import * as https from 'https';
import * as fs from 'fs';
import * as path from 'path';
import { createLogger } from './logger';

const log = createLogger('notifier');

interface TelegramConfig {
  botToken: string;
  chatId: string;
}

export interface BookingDetails {
  date?: string;
  session?: string;
  partySize?: number;
  depositAmount?: number;
  bookingRef?: string;
  email?: string;
  method?: 'layer1-claude' | 'layer2-puppeteer';
}

// --- Message Templates ---

function successMessage(details: BookingDetails): string {
  return [
    '━━━━━━━━━━━━━━━━━━━',
    '✅ REMBAYUNG BOOKED!',
    '━━━━━━━━━━━━━━━━━━━',
    `📅 Date: ${details.date ?? 'unknown'}`,
    `🕐 Session: ${details.session ?? 'unknown'}`,
    `👥 Pax: ${details.partySize ?? 'unknown'}`,
    `💰 Deposit: RM${details.depositAmount ?? '?'}`,
    `🎫 Ref: ${details.bookingRef ?? 'pending'}`,
    `📧 Confirmation sent to: ${details.email ?? 'unknown'}`,
    `🔧 Method: ${details.method ?? 'unknown'}`,
    '━━━━━━━━━━━━━━━━━━━',
  ].join('\n');
}

function failureMessage(
  layer1Reason: string,
  layer2Reason: string,
  elapsed: string
): string {
  return [
    '━━━━━━━━━━━━━━━━━━━',
    '❌ BOOKING FAILED',
    '━━━━━━━━━━━━━━━━━━━',
    `❌ Layer 1: ${layer1Reason}`,
    `❌ Layer 2: ${layer2Reason}`,
    '📸 Screenshot attached',
    `🕐 Duration: ${elapsed}`,
    '━━━━━━━━━━━━━━━━━━━',
  ].join('\n');
}

function soldOutMessage(queueDuration: string): string {
  return [
    '━━━━━━━━━━━━━━━━━━━',
    '🟡 SOLD OUT',
    '━━━━━━━━━━━━━━━━━━━',
    'All slots were sold out before',
    'we could book. Try again tomorrow.',
    `🕐 Queue time: ${queueDuration}`,
    '━━━━━━━━━━━━━━━━━━━',
  ].join('\n');
}

function timeoutMessage(): string {
  return [
    '━━━━━━━━━━━━━━━━━━━',
    '⏰ TIMEOUT',
    '━━━━━━━━━━━━━━━━━━━',
    'Hard timeout reached (5 min).',
    'Neither layer completed.',
    '📸 Screenshot attached',
    '━━━━━━━━━━━━━━━━━━━',
  ].join('\n');
}

// --- Telegram API ---

function telegramRequest(
  botToken: string,
  method: string,
  body: Record<string, unknown>
): Promise<boolean> {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const options = {
      hostname: 'api.telegram.org',
      path: `/bot${botToken}/${method}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
      },
    };

    const req = https.request(options, (res) => {
      let responseBody = '';
      res.on('data', (chunk) => (responseBody += chunk));
      res.on('end', () => {
        if (res.statusCode === 200) {
          log.info(`Telegram ${method} sent successfully`);
          resolve(true);
        } else {
          log.error(`Telegram ${method} failed: ${res.statusCode} ${responseBody}`);
          resolve(false);
        }
      });
    });

    req.on('error', (err) => {
      log.error(`Telegram request error: ${err.message}`);
      resolve(false);
    });

    req.write(data);
    req.end();
  });
}

async function sendMessage(cfg: TelegramConfig, text: string): Promise<boolean> {
  return telegramRequest(cfg.botToken, 'sendMessage', {
    chat_id: cfg.chatId,
    text,
    parse_mode: 'HTML',
  });
}

async function sendPhoto(
  cfg: TelegramConfig,
  photoPath: string,
  caption: string
): Promise<boolean> {
  // For photo uploads we need multipart/form-data — use a simpler approach
  // by reading the file and sending as base64 via the API
  if (!fs.existsSync(photoPath)) {
    log.warn(`Screenshot not found: ${photoPath}`);
    return sendMessage(cfg, caption);
  }

  // Use form-data multipart upload
  return new Promise((resolve) => {
    const boundary = '----FormBoundary' + Date.now().toString(36);
    const photoData = fs.readFileSync(photoPath);
    const filename = path.basename(photoPath);

    const parts: Buffer[] = [];

    // chat_id field
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n${cfg.chatId}\r\n`
      )
    );

    // caption field
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="caption"\r\n\r\n${caption}\r\n`
      )
    );

    // photo field
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="${filename}"\r\nContent-Type: image/png\r\n\r\n`
      )
    );
    parts.push(photoData);
    parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));

    const body = Buffer.concat(parts);

    const options = {
      hostname: 'api.telegram.org',
      path: `/bot${cfg.botToken}/sendPhoto`,
      method: 'POST',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': body.length,
      },
    };

    const req = https.request(options, (res) => {
      let responseBody = '';
      res.on('data', (chunk) => (responseBody += chunk));
      res.on('end', () => {
        if (res.statusCode === 200) {
          log.info('Telegram photo sent successfully');
          resolve(true);
        } else {
          log.error(`Telegram photo failed: ${res.statusCode} ${responseBody}`);
          // Fallback: send text-only
          sendMessage(cfg, caption).then(resolve);
        }
      });
    });

    req.on('error', (err) => {
      log.error(`Telegram photo upload error: ${err.message}`);
      sendMessage(cfg, caption).then(resolve);
    });

    req.write(body);
    req.end();
  });
}

// --- Public API ---

export class Notifier {
  private cfg: TelegramConfig;

  constructor(botToken: string, chatId: string) {
    this.cfg = { botToken, chatId };
  }

  async notifySuccess(details: BookingDetails): Promise<void> {
    const msg = successMessage(details);
    log.info('Sending success notification');
    await sendMessage(this.cfg, msg);
  }

  async notifyFailure(
    layer1Reason: string,
    layer2Reason: string,
    elapsed: string,
    screenshotPath?: string
  ): Promise<void> {
    const msg = failureMessage(layer1Reason, layer2Reason, elapsed);
    log.info('Sending failure notification');
    if (screenshotPath) {
      await sendPhoto(this.cfg, screenshotPath, msg);
    } else {
      await sendMessage(this.cfg, msg);
    }
  }

  async notifySoldOut(queueDuration: string): Promise<void> {
    const msg = soldOutMessage(queueDuration);
    log.info('Sending sold-out notification');
    await sendMessage(this.cfg, msg);
  }

  async notifyTimeout(screenshotPath?: string): Promise<void> {
    const msg = timeoutMessage();
    log.info('Sending timeout notification');
    if (screenshotPath) {
      await sendPhoto(this.cfg, screenshotPath, msg);
    } else {
      await sendMessage(this.cfg, msg);
    }
  }

  async sendTest(): Promise<void> {
    const msg = [
      '━━━━━━━━━━━━━━━━━━━',
      '🧪 TEST NOTIFICATION',
      '━━━━━━━━━━━━━━━━━━━',
      'Rembayung autobook notifier is working.',
      `Sent at: ${new Date().toISOString()}`,
      '━━━━━━━━━━━━━━━━━━━',
    ].join('\n');
    log.info('Sending test notification');
    const ok = await sendMessage(this.cfg, msg);
    if (ok) {
      log.info('Test notification sent successfully');
    } else {
      log.error('Test notification failed');
    }
  }
}
