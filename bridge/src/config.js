import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const ROOT_DIR = path.resolve(__dirname, "..", "..");
export const BRIDGE_DIR = path.resolve(__dirname, "..");
export const EXTENSION_DIR = path.join(ROOT_DIR, "extension");
export const SELECTORS_PATH = path.join(EXTENSION_DIR, "selectors.json");
export const STATE_DIR = path.join(ROOT_DIR, "state");
export const STATE_FILE = path.join(STATE_DIR, "state.json");
export const LOGS_DIR = path.join(ROOT_DIR, "logs");
export const DUMPS_DIR = path.join(LOGS_DIR, "selector-dumps");
export const BRIDGE_LOG_FILE = path.join(LOGS_DIR, "bridge.log");

export const BRIDGE_HOST = "127.0.0.1";
export const BRIDGE_PORT = Number(process.env.FREE_FLOW_PORT || 41777);
export const BRIDGE_URL = `http://${BRIDGE_HOST}:${BRIDGE_PORT}`;
export const BRIDGE_VERSION = "1.0.0";

export const PACING_PRESETS = {
  safe: {
    batchSize: 2,
    itemDelayMs: [2500, 5000],
    batchDelayMs: [18000, 26000],
  },
  normal: {
    batchSize: 4,
    itemDelayMs: [1500, 3000],
    batchDelayMs: [10000, 15000],
  },
  fast: {
    batchSize: 6,
    itemDelayMs: [1000, 2000],
    batchDelayMs: [6000, 10000],
  },
};

export const ANTI_BOT = {
  // Progressive cooldown ranges in ms on "unusual activity"
  backoffMs: [
    [120_000, 180_000], // 1st flag: 2-3 min
    [240_000, 360_000], // 2nd flag: 4-6 min
    [480_000, 600_000], // 3rd+ flag: 8-10 min
  ],
  warmupCountAfterFlag: 2,
  userActivePauseMs: 60_000,
  userActiveMaxWaitMs: 300_000,
  jobTimeoutImageMs: 240_000,
  jobTimeoutVideoMs: 600_000,
  jobTimeoutUtilityMs: 180_000,
  maxTransientRetries: 2,
};

export const ALL_MODES = [
  // Phase 1 (high use from Trashly/Chevron workflows)
  "flow-image-to-image",
  "flow-text-to-image",
  "flow-frame-to-video",
  "flow-ingredients-to-video",
  "flow-upload-assets",
  "flow-rename-asset",
  // Phase 2 (lower use)
  "flow-text-to-video",
  "flow-video-to-video",
  "flow-extend-video",
  "flow-create-character",
  "flow-set-voice",
];

export const PHASE1_MODES = new Set([
  "flow-image-to-image",
  "flow-text-to-image",
  "flow-frame-to-video",
  "flow-ingredients-to-video",
  "flow-upload-assets",
  "flow-rename-asset",
]);

export const IMAGE_MODES = new Set(["flow-text-to-image", "flow-image-to-image"]);
export const VIDEO_MODES = new Set([
  "flow-text-to-video",
  "flow-frame-to-video",
  "flow-ingredients-to-video",
  "flow-video-to-video",
  "flow-extend-video",
]);

export const IMAGE_MODELS = new Set([
  "nano-banana-3",
  "nano-banana-pro", // alias for nano-banana-3
  "nano-banana-2",
  "nano-banana-2-lite",
]);

export const VIDEO_MODELS = new Set([
  "omni-flash",
  "veo-3.1-lite",
  "veo-3.1-lite-lower-priority",
  "veo-3.1-fast",
  "veo-3.1-quality",
]);

export const IMAGE_ASPECT_RATIOS = new Set([
  "16:9", "9:16", "1:1", "4:3", "3:4",
  "8:1", "4:1", "21:9", "3:2", "5:4", "1:8", "1:4", "2:3", "4:5",
]);
export const WIDE_ONLY_IMAGE_RATIOS = new Set([
  "8:1", "4:1", "21:9", "3:2", "5:4", "1:8", "1:4", "2:3", "4:5",
]);
export const VIDEO_ASPECT_RATIOS = new Set(["16:9", "9:16"]);
