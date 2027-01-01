$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$BridgeDir = Join-Path $Root "bridge"
$ExtDir = Join-Path $Root "extension"
$McpEntry = (Join-Path $BridgeDir "src\mcp-server.js") -replace "\\", "/"

Write-Host "=== FlowBridge Setup ===" -ForegroundColor Cyan

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Error "Node.js 20+ is required. Install it from https://nodejs.org and re-run setup.ps1"
}

Write-Host "Node: $(node -v)"
Write-Host "Installing bridge dependencies..."
Push-Location $BridgeDir
npm install --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { Pop-Location; throw "npm install failed" }
npm test
Pop-Location

Write-Host ""
Write-Host "=== Done! 2 Quick Steps Left ===" -ForegroundColor Green
Write-Host "1. Open Chrome -> chrome://extensions -> enable Developer mode -> Load unpacked -> select:"
Write-Host "   $ExtDir" -ForegroundColor Yellow
Write-Host ""
Write-Host "2. Add this to your MCP config (e.g. ~/.gemini/config/mcp_config.json or Claude Code MCP config):"
Write-Host @"
{
  "mcpServers": {
    "free-flow-bridge": {
      "command": "node",
      "args": ["$McpEntry"]
    }
  }
}
"@ -ForegroundColor Gray
Write-Host ""
Write-Host "3. Optional: install ffmpeg to auto-convert WebP -> PNG when saving .png filenames."
