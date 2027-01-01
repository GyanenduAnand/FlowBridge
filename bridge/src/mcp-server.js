import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ALL_MODES, BRIDGE_URL } from "./config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_ENTRY = path.join(__dirname, "bridge-server.js");

async function isBridgeUp() {
  try {
    const res = await fetch(`${BRIDGE_URL}/health`, { signal: AbortSignal.timeout(1200) });
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureBridge() {
  if (await isBridgeUp()) return;
  const child = spawn(process.execPath, [BRIDGE_ENTRY], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();

  for (let i = 0; i < 20; i += 1) {
    await new Promise((r) => setTimeout(r, 200));
    if (await isBridgeUp()) return;
  }
  throw new Error(`Could not start free-flow-bridge daemon at ${BRIDGE_URL}`);
}

async function api(route, { method = "GET", body } = {}) {
  await ensureBridge();
  const res = await fetch(`${BRIDGE_URL}${route}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) {
    const detail = Array.isArray(data.errors) ? data.errors.join("; ") : (data.error || `HTTP ${res.status}`);
    throw new Error(detail);
  }
  return data;
}

function textResult(obj) {
  return {
    content: [{ type: "text", text: JSON.stringify(obj, null, 2) }],
  };
}

const server = new McpServer({
  name: "free-flow-bridge",
  version: "1.0.0",
});

server.tool(
  "flow_status",
  "Check free-flow-bridge daemon, Chrome extension connection, Flow tab visibility, layout, anti-bot cooldown, queue counts, and pacing settings.",
  {},
  async () => textResult(await api("/status"))
);

server.tool(
  "flow_doctor",
  "Run a live selector healthcheck inside the open Google Flow tab and save a DOM/ARIA snapshot dump if any control moved or is missing.",
  {},
  async () => textResult(await api("/doctor", { method: "POST" }))
);

server.tool(
  "flow_generate",
  "Queue an image, video, upload, or rename job on Google Flow via the free local Chrome extension. No extension daily cap. Supports direct output_dir + filename saving and SHA-256 upload deduplication.",
  {
    mode: z.enum(ALL_MODES),
    prompt: z.string().default(""),
    model: z.string().optional(),
    aspect_ratio: z.string().optional(),
    duration: z.union([z.string(), z.number()]).optional(),
    outputs: z.number().int().min(1).max(4).optional(),
    image_paths: z.array(z.string()).optional(),
    asset_names: z.array(z.string()).optional(),
    video_path: z.string().optional(),
    new_name: z.string().optional(),
    new_project: z.boolean().optional(),
    folder: z.string().optional(),
    output_dir: z.string().optional(),
    filename: z.string().optional(),
    index: z.number().int().optional(),
    wait: z.boolean().optional(),
    wait_timeout_sec: z.number().int().min(5).max(60).optional(),
  },
  async (args) => {
    const res = await api("/jobs", { method: "POST", body: args });
    if (args.wait && res.job?.id) {
      const waited = await api(`/jobs/${res.job.id}/wait?timeoutMs=${(args.wait_timeout_sec || 40) * 1000}`);
      return textResult({ ...waited, warnings: res.warnings });
    }
    return textResult(res);
  }
);

server.tool(
  "flow_get_job",
  "Get a job's current status, waiting up to wait_timeout_sec (default 40s) for completion.",
  {
    job_id: z.string(),
    wait_timeout_sec: z.number().int().min(1).max(60).optional(),
  },
  async ({ job_id, wait_timeout_sec }) =>
    textResult(await api(`/jobs/${job_id}/wait?timeoutMs=${(wait_timeout_sec || 40) * 1000}`))
);

server.tool(
  "flow_list_jobs",
  "List recent jobs in the queue (optionally filtered by status or run folder name).",
  {
    status: z.enum(["queued", "running", "downloading", "done", "failed", "cancelled"]).optional(),
    run: z.string().optional(),
    limit: z.number().int().min(1).max(200).optional(),
  },
  async ({ status, run, limit }) => {
    const q = new URLSearchParams();
    if (status) q.set("status", status);
    if (run) q.set("run", run);
    if (limit) q.set("limit", String(limit));
    return textResult(await api(`/jobs?${q.toString()}`));
  }
);

server.tool(
  "flow_control",
  "Pause, resume, or stop the free-flow-bridge queue, or update pacing/upscale settings.",
  {
    action: z.enum(["pause", "resume", "stop", "settings"]),
    reason: z.string().optional(),
    pacing: z.enum(["safe", "normal", "fast"]).optional(),
    batchSize: z.number().int().min(1).max(8).optional(),
    download2k: z.boolean().optional(),
    download1080p: z.boolean().optional(),
    useDebugger: z.boolean().optional(),
  },
  async ({ action, reason, ...settings }) => {
    if (action === "pause") return textResult(await api("/queue/pause", { method: "POST", body: { reason } }));
    if (action === "resume") return textResult(await api("/queue/resume", { method: "POST" }));
    if (action === "stop") return textResult(await api("/queue/stop", { method: "POST", body: { reason } }));
    return textResult(await api("/settings", { method: "POST", body: settings }));
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
