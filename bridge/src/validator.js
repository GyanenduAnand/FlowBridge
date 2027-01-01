import fs from "node:fs";
import path from "node:path";
import {
  ALL_MODES,
  IMAGE_ASPECT_RATIOS,
  IMAGE_MODES,
  IMAGE_MODELS,
  VIDEO_ASPECT_RATIOS,
  VIDEO_MODES,
  VIDEO_MODELS,
  WIDE_ONLY_IMAGE_RATIOS,
} from "./config.js";

export function normalizeModel(model, mode) {
  if (!model) {
    if (IMAGE_MODES.has(mode)) return "nano-banana-3";
    if (VIDEO_MODES.has(mode)) return "omni-flash";
    return null;
  }
  if (model === "nano-banana-pro") return "nano-banana-3";
  return model;
}

export function getMediaKind(mode) {
  if (IMAGE_MODES.has(mode)) return "image";
  if (VIDEO_MODES.has(mode)) return "video";
  return "utility";
}

export function validateJobInput(input) {
  const errors = [];
  const warnings = [];

  if (!input || typeof input !== "object") {
    return { ok: false, errors: ["Invalid job payload"], warnings, normalized: null };
  }

  const mode = input.mode;
  if (!ALL_MODES.includes(mode)) {
    errors.push(`Unsupported mode "${mode}". Allowed: ${ALL_MODES.join(", ")}`);
    return { ok: false, errors, warnings, normalized: null };
  }

  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (mode !== "flow-upload-assets" && mode !== "flow-rename-asset" && mode !== "flow-set-voice" && !prompt) {
    errors.push(`Mode "${mode}" requires a non-empty prompt.`);
  }

  const model = normalizeModel(input.model || input.image_model, mode);
  const imagePaths = Array.isArray(input.image_paths) ? input.image_paths.filter(Boolean) : [];
  const assetNames = Array.isArray(input.asset_names) ? input.asset_names.filter(Boolean) : [];
  const outputs = input.outputs == null ? 1 : Number(input.outputs);
  const totalRefs = imagePaths.length + assetNames.length;

  if (!Number.isInteger(outputs) || outputs < 1 || outputs > 4) {
    errors.push(`outputs must be an integer between 1 and 4 (got ${input.outputs}).`);
  }

  // Verify local files exist before touching the browser
  for (const p of imagePaths) {
    if (!path.isAbsolute(p)) {
      errors.push(`image_path must be absolute: "${p}"`);
    } else if (!fs.existsSync(p)) {
      errors.push(`image_path not found: "${p}"`);
    }
  }

  if (input.video_path) {
    if (!path.isAbsolute(input.video_path) || !fs.existsSync(input.video_path)) {
      errors.push(`video_path not found or not absolute: "${input.video_path}"`);
    }
  }

  let aspectRatio = input.aspect_ratio || "16:9";
  let duration = input.duration ? String(input.duration) : null;

  if (IMAGE_MODES.has(mode)) {
    if (model && !IMAGE_MODELS.has(model)) {
      errors.push(`Invalid image model "${model}". Allowed: ${[...IMAGE_MODELS].join(", ")}`);
    }
    if (!IMAGE_ASPECT_RATIOS.has(aspectRatio)) {
      errors.push(`Invalid image aspect_ratio "${aspectRatio}".`);
    }
    if (mode === "flow-image-to-image") {
      if (totalRefs < 1) errors.push(`flow-image-to-image requires at least 1 reference in image_paths or asset_names.`);
      if (totalRefs > 10) errors.push(`flow-image-to-image allows at most 10 references (got ${totalRefs}).`);
    }
  }

  if (VIDEO_MODES.has(mode)) {
    if (model && !VIDEO_MODELS.has(model)) {
      errors.push(`Invalid video model "${model}". Allowed: ${[...VIDEO_MODELS].join(", ")}`);
    }
    if (!VIDEO_ASPECT_RATIOS.has(aspectRatio)) {
      warnings.push(`Video supports 16:9 or 9:16 only; normalizing "${aspectRatio}" -> "16:9".`);
      aspectRatio = "16:9";
    }
    if (model === "omni-flash") {
      if (duration) {
        const d = Number(duration);
        if (!Number.isInteger(d) || d < 3 || d > 15) {
          errors.push(`omni-flash duration must be an integer 3..15 (got "${duration}").`);
        }
      } else {
        duration = "6";
      }
    } else {
      if (duration && duration !== "8") {
        warnings.push(`${model} duration is fixed at 8s; ignoring duration "${duration}".`);
      }
      duration = "8";
    }

    if (mode === "flow-frame-to-video") {
      if (totalRefs < 1 || totalRefs > 2) {
        errors.push(`flow-frame-to-video requires 1 (start) or 2 (start + end) frame references (got ${totalRefs}).`);
      }
    } else if (mode === "flow-ingredients-to-video") {
      if (totalRefs < 1) {
        errors.push(`flow-ingredients-to-video requires at least 1 reference.`);
      }
      const cap =
        model === "omni-flash" ? 7 :
        model === "veo-3.1-quality" ? 0 :
        3;
      if (cap === 0) {
        errors.push(`veo-3.1-quality does not support ingredients. Use omni-flash (up to 7) or veo-3.1-lite/fast (up to 3).`);
      } else if (totalRefs > cap) {
        errors.push(`Model "${model}" supports at most ${cap} ingredients (got ${totalRefs}). Use omni-flash for 4-7 or combine into reference sheets.`);
      }
    } else if (mode === "flow-video-to-video") {
      if (!input.video_path && assetNames.length < 1) {
        errors.push(`flow-video-to-video requires video_path or asset_names[0].`);
      }
      if (model !== "omni-flash") {
        errors.push(`flow-video-to-video is supported on omni-flash only.`);
      }
    }
  }

  if (mode === "flow-upload-assets" && imagePaths.length < 1) {
    errors.push(`flow-upload-assets requires at least 1 path in image_paths.`);
  }

  if (mode === "flow-rename-asset") {
    if (!input.asset_name && assetNames.length < 1) {
      errors.push(`flow-rename-asset requires asset_name (or asset_names[0]).`);
    }
    if (!input.new_name) {
      errors.push(`flow-rename-asset requires new_name.`);
    }
  }

  if (input.output_dir && !path.isAbsolute(input.output_dir)) {
    errors.push(`output_dir must be an absolute path: "${input.output_dir}"`);
  }

  const finalModel = model;

  if (errors.length > 0) {
    return { ok: false, errors, warnings, normalized: null };
  }

  return {
    ok: true,
    errors: [],
    warnings,
    normalized: {
      mode,
      kind: getMediaKind(mode),
      prompt,
      model: finalModel,
      aspectRatio,
      duration,
      outputs,
      imagePaths,
      assetNames: assetNames.length ? assetNames : (input.asset_name ? [input.asset_name] : []),
      videoPath: input.video_path || null,
      newName: input.new_name || null,
      newProject: Boolean(input.new_project),
      folder: input.folder || "free-flow-bridge",
      outputDir: input.output_dir || null,
      filename: input.filename || null,
      index: input.index != null ? Number(input.index) : null,
      runName: input.folder || input.run_name || null,
      voice: input.voice || null,
      voiceStyle: input.voice_style || null,
      voiceName: input.voice_name || null,
      bodyPrompt: input.body_prompt || null,
      characterName: input.character_name || input.new_name || null,
    },
  };
}
