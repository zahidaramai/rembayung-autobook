#!/bin/bash
set -euo pipefail

# Rembayung Auto-Booking — launchd uninstaller

PLIST_DST="$HOME/Library/LaunchAgents/com.klcube.rembayung.plist"
LABEL="com.klcube.rembayung"

if [ ! -f "$PLIST_DST" ]; then
  echo "Agent not installed (plist not found)"
  exit 0
fi

echo "Unloading $LABEL..."
launchctl unload "$PLIST_DST" 2>/dev/null || true

echo "Removing plist..."
rm -f "$PLIST_DST"

echo ""
echo "Rembayung agent uninstalled."
echo "Project files are untouched — only the scheduler was removed."
echo ""
