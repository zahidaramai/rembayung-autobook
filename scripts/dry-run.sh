#!/bin/bash
set -euo pipefail

# Rembayung Auto-Booking — Manual Dry Run
# Runs the booking flow without submitting payment.
# Use this to test the full flow, validate selectors, and observe behavior.

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

cd "$PROJECT_DIR"

# Check build
if [ ! -f "dist/orchestrator.js" ]; then
  echo "Building project first..."
  npm run build
fi

# Check .env
if [ ! -f ".env" ]; then
  echo "ERROR: .env file not found"
  echo "Copy .env.example to .env and fill in your details"
  exit 1
fi

echo ""
echo "================================"
echo "  Rembayung Dry Run"
echo "================================"
echo "  Payment will NOT be submitted"
echo "  Screenshots saved to: screenshots/"
echo "  Logs saved to: logs/"
echo "================================"
echo ""

# Run with --dry-run flag
# Pass additional flags if provided (e.g., --puppeteer-only)
node dist/orchestrator.js --dry-run "$@"
