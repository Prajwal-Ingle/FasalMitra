/**
 * FasalMitra AI - Browser-Native YOLO11s ONNX Runtime Inference & Canvas Annotation Engine
 * Replaces server.py + core/detector.py + core/preprocessing.py + core/postprocessing.py
 */
import * as ort from 'onnxruntime-web/wasm';
import { BOX_COLORS, PEST_CLASSES, getPestDetails } from './pestData';

ort.env.wasm.wasmPaths = '/ort/';
ort.env.wasm.numThreads = 1;

const MODEL_URL = '/models/best.onnx';
const INPUT_SIZE = 640;
const DEFAULT_CONF_THRESHOLD = 0.25;
const DEFAULT_IOU_THRESHOLD = 0.45;
const MIN_DIMENSION = 32;
const MAX_DIMENSION = 8192;

let sessionPromise = null;

/**
 * Lazily initializes and caches the ONNX Runtime inference session.
 */
export async function getDetectorSession() {
  if (!sessionPromise) {
    sessionPromise = ort.InferenceSession.create(MODEL_URL, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    }).catch((err) => {
      sessionPromise = null;
      throw err;
    });
  }
  return sessionPromise;
}

function hexToRgb(hex) {
  const clean = hex.replace('#', '');
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function toTitleCase(str) {
  return str.replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Loads an uploaded File/Blob or URL/data-URI into a clean RGB canvas
 * with EXIF orientation applied by the browser's image decoder.
 */
async function loadSourceToCanvas({ file, imageUrl }) {
  let blob = file;
  if (!blob && imageUrl) {
    const res = await fetch(imageUrl);
    if (!res.ok) {
      throw new Error(`Failed to load image (${res.status})`);
    }
    blob = await res.blob();
  }
  if (!blob) {
    throw new Error('No image provided. Upload a file, capture via camera, or select a sample.');
  }

  let bitmap = null;
  let width = 0;
  let height = 0;

  if (typeof createImageBitmap === 'function') {
    bitmap = await createImageBitmap(blob);
    width = bitmap.width;
    height = bitmap.height;
  } else {
    const objectUrl = URL.createObjectURL(blob);
    try {
      bitmap = await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('Failed to decode image.'));
        img.src = objectUrl;
      });
      width = bitmap.naturalWidth || bitmap.width;
      height = bitmap.naturalHeight || bitmap.height;
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  try {
    if (width < MIN_DIMENSION || height < MIN_DIMENSION) {
      throw new Error(`Image dimensions too small (${width}x${height}). Minimum ${MIN_DIMENSION}x${MIN_DIMENSION} required.`);
    }

    let targetW = width;
    let targetH = height;
    if (width > MAX_DIMENSION || height > MAX_DIMENSION) {
      const scale = Math.min(MAX_DIMENSION / width, MAX_DIMENSION / height);
      targetW = Math.round(width * scale);
      targetH = Math.round(height * scale);
    }

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0, targetW, targetH);
    return canvas;
  } finally {
    if (bitmap && typeof bitmap.close === 'function') {
      bitmap.close();
    }
  }
}

/**
 * Letterboxes an HTMLCanvasElement to 640x640 RGB NCHW Float32Array [0..1].
 */
function preprocessLetterbox(sourceCanvas, targetSize = INPUT_SIZE) {
  const origW = sourceCanvas.width;
  const origH = sourceCanvas.height;

  const r = Math.min(targetSize / origW, targetSize / origH);
  const newW = Math.round(origW * r);
  const newH = Math.round(origH * r);

  const dw = (targetSize - newW) / 2;
  const dh = (targetSize - newH) / 2;
  const padX = Math.round(dw - 0.1);
  const padY = Math.round(dh - 0.1);

  const lbCanvas = document.createElement('canvas');
  lbCanvas.width = targetSize;
  lbCanvas.height = targetSize;
  const ctx = lbCanvas.getContext('2d');

  ctx.fillStyle = 'rgb(114, 114, 114)';
  ctx.fillRect(0, 0, targetSize, targetSize);
  ctx.drawImage(sourceCanvas, 0, 0, origW, origH, padX, padY, newW, newH);

  const { data } = ctx.getImageData(0, 0, targetSize, targetSize);
  const planeSize = targetSize * targetSize;
  const floatData = new Float32Array(3 * planeSize);

  for (let i = 0; i < planeSize; i++) {
    const rgbaIdx = i * 4;
    floatData[i] = data[rgbaIdx] / 255.0;
    floatData[planeSize + i] = data[rgbaIdx + 1] / 255.0;
    floatData[2 * planeSize + i] = data[rgbaIdx + 2] / 255.0;
  }

  return {
    tensor: new ort.Tensor('float32', floatData, [1, 3, targetSize, targetSize]),
    origW,
    origH,
    r,
    padX,
    padY,
  };
}

function computeIoU(a, b) {
  const x1 = Math.max(a[0], b[0]);
  const y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(a[2], b[2]);
  const y2 = Math.min(a[3], b[3]);

  const interW = Math.max(0, x2 - x1);
  const interH = Math.max(0, y2 - y1);
  const interArea = interW * interH;
  if (interArea <= 0) return 0;

  const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
  const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  return interArea / (areaA + areaB - interArea + 1e-6);
}

/**
 * Decodes YOLO11s ONNX output [1, 106, 8400] and applies class-aware NMS.
 */
function decodeYoloOutput(outputTensor, meta, confThreshold, iouThreshold) {
  const [, numChannels, numAnchors] = outputTensor.dims;
  const numClasses = numChannels - 4;
  const data = outputTensor.data;
  const { origW, origH, r, padX, padY } = meta;

  const candidates = [];

  for (let i = 0; i < numAnchors; i++) {
    let bestClass = -1;
    let bestScore = -1;

    for (let c = 0; c < numClasses; c++) {
      const score = data[(4 + c) * numAnchors + i];
      if (score > bestScore) {
        bestScore = score;
        bestClass = c;
      }
    }

    if (bestScore < confThreshold || bestClass < 0) continue;

    const cx = data[i];
    const cy = data[numAnchors + i];
    const w = data[2 * numAnchors + i];
    const h = data[3 * numAnchors + i];

    const x1 = Math.max(0, Math.min(origW, (cx - w / 2 - padX) / r));
    const y1 = Math.max(0, Math.min(origH, (cy - h / 2 - padY) / r));
    const x2 = Math.max(0, Math.min(origW, (cx + w / 2 - padX) / r));
    const y2 = Math.max(0, Math.min(origH, (cy + h / 2 - padY) / r));

    if (x2 <= x1 || y2 <= y1) continue;

    candidates.push({
      class_id: bestClass,
      class_name: PEST_CLASSES[bestClass] || `Class_${bestClass}`,
      confidence: bestScore,
      xyxy: [x1, y1, x2, y2],
    });
  }

  candidates.sort((a, b) => b.confidence - a.confidence);

  // Class-aware NMS (matches Ultralytics agnostic_nms=False)
  const kept = [];
  for (const cand of candidates) {
    let suppressed = false;
    for (const prev of kept) {
      if (prev.class_id === cand.class_id && computeIoU(prev.xyxy, cand.xyxy) > iouThreshold) {
        suppressed = true;
        break;
      }
    }
    if (!suppressed) {
      kept.push(cand);
    }
  }

  return kept.map((box, idx) => {
    const [x1, y1, x2, y2] = box.xyxy;
    return {
      box_id: idx + 1,
      class_id: box.class_id,
      class_name: box.class_name,
      confidence: box.confidence,
      confidence_pct: Math.round(box.confidence * 1000) / 10,
      xyxy: [
        Math.round(x1 * 10) / 10,
        Math.round(y1 * 10) / 10,
        Math.round(x2 * 10) / 10,
        Math.round(y2 * 10) / 10,
      ],
      xyxy_norm: [
        Math.round((x1 / origW) * 10000) / 10000,
        Math.round((y1 / origH) * 10000) / 10000,
        Math.round((x2 / origW) * 10000) / 10000,
        Math.round((y2 / origH) * 10000) / 10000,
      ],
      width_px: Math.round((x2 - x1) * 10) / 10,
      height_px: Math.round((y2 - y1) * 10) / 10,
    };
  });
}

function calculateInfestationSeverity(numDetections) {
  if (numDetections === 0) {
    return {
      level: 'Healthy / No Pests Detected',
      color: '#166534',
      badge: 'Crop Clear',
      css_class: 'badge-healthy',
      description: 'Your crop foliage appears healthy and free of common recognized pests.',
    };
  }
  if (numDetections === 1) {
    return {
      level: 'Mild / Isolated Pest',
      color: '#0284C7',
      badge: 'Single Pest',
      css_class: 'badge-warning',
      description: 'An isolated pest was spotted. Check nearby plants to stop early spread.',
    };
  }
  if (numDetections <= 4) {
    return {
      level: 'Moderate Attention Needed',
      color: '#D97706',
      badge: 'Moderate Spread',
      css_class: 'badge-warning',
      description: 'Multiple pests detected on this plant. Organic or cultural treatment recommended.',
    };
  }
  return {
    level: 'Action Recommended (High Pest Count)',
    color: '#DC2626',
    badge: 'High Infestation',
    css_class: 'badge-severe',
    description: 'High number of pests found. Timely crop protection advised to avoid yield loss.',
  };
}

/**
 * Draws high-contrast bounding boxes and pill labels on a copy of the source canvas.
 */
function drawAnnotatedDataUrl(sourceCanvas, boxes) {
  const outCanvas = document.createElement('canvas');
  outCanvas.width = sourceCanvas.width;
  outCanvas.height = sourceCanvas.height;
  const ctx = outCanvas.getContext('2d');
  ctx.drawImage(sourceCanvas, 0, 0);

  if (!boxes || boxes.length === 0) {
    return outCanvas.toDataURL('image/jpeg', 0.95);
  }

  const w = outCanvas.width;
  const h = outCanvas.height;
  const lineW = Math.max(3, Math.floor(Math.min(w, h) / 220));
  const fontSize = Math.max(14, Math.floor(Math.min(w, h) / 34));
  ctx.font = `700 ${fontSize}px system-ui, -apple-system, sans-serif`;
  ctx.textBaseline = 'top';

  for (const box of boxes) {
    const hexColor = BOX_COLORS[box.class_id % BOX_COLORS.length];
    const [r, g, b] = hexToRgb(hexColor);
    const [x1, y1, x2, y2] = box.xyxy;

    ctx.strokeStyle = hexColor;
    ctx.lineWidth = lineW;
    ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);

    const labelText = `${toTitleCase(box.class_name)} (${box.confidence_pct.toFixed(0)}%)`;
    const metrics = ctx.measureText(labelText);
    const textW = metrics.width;
    const textH = fontSize * 1.15;
    const padding = 6;

    const badgeH = textH + padding * 2;
    const badgeY1 = y1 - badgeH >= 0 ? y1 - badgeH : y1;
    const badgeX1 = Math.max(0, x1);
    const badgeW = Math.min(w - badgeX1, textW + padding * 2);

    ctx.fillStyle = hexColor;
    ctx.fillRect(badgeX1, badgeY1, badgeW, badgeH);

    const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255.0;
    ctx.fillStyle = luminance > 0.65 ? '#112A1A' : '#FFFFFF';
    ctx.fillText(labelText, badgeX1 + padding, badgeY1 + padding);
  }

  return outCanvas.toDataURL('image/jpeg', 0.95);
}

/**
 * Runs complete pest detection entirely in the browser via ONNX Runtime Web.
 */
export async function detectPestsInBrowser({
  file = null,
  imageUrl = null,
  crop = 'General Field Crop',
  confThreshold = DEFAULT_CONF_THRESHOLD,
  iouThreshold = DEFAULT_IOU_THRESHOLD,
}) {
  const sourceCanvas = await loadSourceToCanvas({ file, imageUrl });
  const originalB64 = sourceCanvas.toDataURL('image/jpeg', 0.95);

  const session = await getDetectorSession();
  const { tensor, ...meta } = preprocessLetterbox(sourceCanvas, INPUT_SIZE);

  const inputName = session.inputNames[0];
  const t0 = performance.now();
  const outputs = await session.run({ [inputName]: tensor });
  const inferenceTimeMs = Math.round((performance.now() - t0) * 10) / 10;

  const outputTensor = outputs[session.outputNames[0]];
  const boxes = decodeYoloOutput(outputTensor, meta, confThreshold, iouThreshold);

  const classCounts = {};
  let maxConf = 0;
  for (const box of boxes) {
    classCounts[box.class_name] = (classCounts[box.class_name] || 0) + 1;
    if (box.confidence > maxConf) maxConf = box.confidence;
  }

  const remedies = {};
  for (const pestName of Object.keys(classCounts)) {
    const details = getPestDetails(pestName);
    remedies[pestName] = {
      common_name: details.common_name || toTitleCase(pestName),
      hindi_name: details.hindi_name || '',
      how_to_spot: details.how_to_spot || '',
      damage_risk: details.damage_risk || '',
      prevention_organic: details.prevention_organic || '',
      natural_predators: details.natural_predators || '',
      recommended_treatment: details.recommended_treatment || '',
    };
  }

  const annotatedB64 = drawAnnotatedDataUrl(sourceCanvas, boxes);
  const severity = calculateInfestationSeverity(boxes.length);

  return {
    success: true,
    num_detections: boxes.length,
    max_confidence_pct: Math.round(maxConf * 1000) / 10,
    inference_time_ms: inferenceTimeMs,
    severity,
    boxes,
    class_counts: classCounts,
    remedies,
    crop_context: crop,
    annotated_image: annotatedB64,
    original_image: originalB64,
  };
}
