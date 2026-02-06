#!/bin/bash
set -euo pipefail

# Rembayung Auto-Booking — launchd installer
# Installs the LaunchAgent plist so the booking script runs daily at 8:55 PM

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
PLIST_SRC="$SCRIPT_DIR/com.klcube.rembayung.plist"
PLIST_DST="$HOME/Library/LaunchAgents/com.klcube.rembayung.plist"
LABEL="com.klcube.rembayung"

# Find node binary
NODE_PATH="$(which node 2>/dev/null || echo "")"
if [ -z "$NODE_PATH" ]; then
  echo "ERROR: node not found in PATH"
  echo "Install Node.js 20+ and try again"
  exit 1
fi

NODE_VERSION=$("$NODE_PATH" -v | sed 's/v//' | cut -d. -f1)
if [ "$NODE_VERSION" -lt 20 ]; then
  echo "ERROR: Node.js 20+ required (found v$("$NODE_PATH" -v))"
  exit 1
fi

# Check that project is built
if [ ! -f "$PROJECT_DIR/dist/orchestrator.js" ]; then
  echo "ERROR: dist/orchestrator.js not found"
  echo "Run 'npm run build' first"
  exit 1
fi

# Check .env exists
if [ ! -f "$PROJECT_DIR/.env" ]; then
  echo "ERROR: .env file not found"
  echo "Copy .env.example to .env and fill in your details"
  exit 1
fi

# Ensure logs directory exists
mkdir -p "$PROJECT_DIR/logs"

# Unload existing agent if present
if launchctl list 2>/dev/null | grep -q "$LABEL"; then
  echo "Unloading existing agent..."
  launchctl unload "$PLIST_DST" 2>/dev/null || true
fi

# Generate plist with correct paths
sed \
  -e "s|__NODE_PATH__|$NODE_PATH|g" \
  -e "s|__PROJECT_DIR__|$PROJECT_DIR|g" \
  "$PLIST_SRC" > "$PLIST_DST"

# Load the agent
launchctl load "$PLIST_DST"

echo ""
echo "================================================"
echo "  Rembayung Auto-Booking Agent Installed"
echo "================================================"
echo ""
echo "  Schedule:  Daily at 8:55 PM MYT"
echo "  Node:      $NODE_PATH (v$("$NODE_PATH" -v))"
echo "  Project:   $PROJECT_DIR"
echo "  Plist:     $PLIST_DST"
echo "  Logs:      $PROJECT_DIR/logs/"
echo ""
echo "  Commands:"
echo "    launchctl list | grep rembayung      # Check status"
echo "    launchctl unload \"$PLIST_DST\"  # Disable"
echo "    launchctl load \"$PLIST_DST\"    # Re-enable"
echo ""
echo "  Quick test:"
echo "    npm run dry-run                      # Manual dry run"
echo "    npm run test-notify                  # Test Telegram"
echo ""
