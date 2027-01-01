#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BRIDGE_DIR="$ROOT/bridge"
EXT_DIR="$ROOT/extension"
MCP_ENTRY="$BRIDGE_DIR/src/mcp-server.js"

echo "=== FlowBridge Setup ==="

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js 20+ is required. Install from https://nodejs.org and re-run ./setup.sh"
  exit 1
fi

echo "Node: $(node -v)"
echo "Installing bridge dependencies..."
cd "$BRIDGE_DIR"
npm install --no-audit --no-fund
npm test

cat <<EOF

=== Done! 2 Quick Steps Left ===
1. Open Chrome -> chrome://extensions -> enable Developer mode -> Load unpacked -> select:
   $EXT_DIR

2. Add this to your MCP config (e.g. ~/.gemini/config/mcp_config.json or Claude Code MCP config):
{
  "mcpServers": {
    "free-flow-bridge": {
      "command": "node",
      "args": ["$MCP_ENTRY"]
    }
  }
}

3. Optional: install ffmpeg to auto-convert WebP -> PNG when saving .png filenames.
EOF
