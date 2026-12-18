/**
 * Leaf disease detection: EfficientNet-B0 trained on PlantVillage + PlantDoc
 * (see ml/README.md), run locally with onnxruntime-node. No external API.
 */
const path = require('path');
const fs = require('fs');
const sharp = require('sharp');
const { CROPS, GROUPS, CLASSES } = require('../ml/diseaseInfo');

const MODEL_DIR = path.join(__dirname, '..', 'ml', 'models');
const SIZE = 224;
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

// Probability needed to show a specific answer. Below these the user gets
// the symptom type or "not sure" + a Plant Doctor suggestion instead of a guess.
const T_DISEASE = 0.55;
const T_GROUP = 0.55;
const T_NOT_PLANT = 0.5;

let state = null; // { session, ort, labels, version }

async function load() {
  if (state) return state;
  const ort = require('onnxruntime-node');
  const labels = JSON.parse(fs.readFileSync(path.join(MODEL_DIR, 'labels.json'), 'utf8'));
  const session = await ort.InferenceSession.create(path.join(MODEL_DIR, 'leaf_disease.onnx'), { intraOpNumThreads: 2 });
  const stat = fs.statSync(path.join(MODEL_DIR, 'leaf_disease.onnx'));
  state = { ort, session, labels, version: `effb0-${stat.mtime.toISOString().slice(0, 10)}` };
  return state;
}

const cropOf = (label) => label.split('___')[0];
const groupOf = (label) => {
  if (label === 'not_plant') return null;
  if (label.endsWith('___healthy')) return 'healthy';
  return CLASSES[label]?.group || 'leaf_spot';
};

// Same as torchvision Resize(256) + CenterCrop(224) + Normalize, NCHW float32.
// Returns the image and its horizontal mirror as a batch of 2.
async function preprocess(imagePath) {
  const resized = await sharp(imagePath)
    .rotate() // apply EXIF orientation from phone cameras
    .flatten({ background: '#ffffff' })
    .resize(256, 256, { fit: 'outside', kernel: 'cubic' })
    .toBuffer({ resolveWithObject: true });
  const { width, height } = resized.info;
  const { data } = await sharp(resized.data)
    .extract({ left: Math.floor((width - SIZE) / 2), top: Math.floor((height - SIZE) / 2), width: SIZE, height: SIZE })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const plane = SIZE * SIZE;
  const out = new Float32Array(2 * 3 * plane);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const src = (y * SIZE + x) * 3;
      const dst = y * SIZE + x;
      const mirror = y * SIZE + (SIZE - 1 - x);
      for (let c = 0; c < 3; c++) {
        const v = (data[src + c] / 255 - MEAN[c]) / STD[c];
        out[c * plane + dst] = v;
        out[3 * plane + c * plane + mirror] = v;
      }
    }
  }
  return out;
}

function softmax(logits, ids) {
  const max = Math.max(...ids.map((i) => logits[i]));
  const exps = ids.map((i) => Math.exp(logits[i] - max));
  const sum = exps.reduce((a, b) => a + b, 0);
  const p = new Array(logits.length).fill(0);
  ids.forEach((i, k) => { p[i] = exps[k] / sum; });
  return p;
}

function groupResult(key) {
  const g = GROUPS[key];
  return { group: key, title: g.title, type: g.type, description: g.description, treatment: g.treatment, prevention: g.prevention };
}

function cropInfo(key) {
  return key && CROPS[key] ? { key, ...CROPS[key] } : null;
}

/** Crops the user can pick in the app ("What plant is this?"). */
function supportedCrops() {
  return Object.entries(CROPS).map(([key, c]) => ({ key, ...c }));
}

/**
 * @param {string} imagePath
 * @param {{ crop?: string }} opts crop: a CROPS key the user picked, 'other' for
 *   plants the model does not know (roses, money plant…), or empty for auto.
 */
async function diagnose(imagePath, { crop } = {}) {
  const { ort, session, labels, version } = await load();
  const input = new ort.Tensor('float32', await preprocess(imagePath), [2, 3, SIZE, SIZE]);
  const { logits } = await session.run({ input });
  const n = labels.length;
  const avg = Array.from({ length: n }, (_, i) => (logits.data[i] + logits.data[n + i]) / 2);

  const all = labels.map((_, i) => i);
  const pAll = softmax(avg, all);
  const notPlantIdx = labels.indexOf('not_plant');
  const base = { model_version: version };

  if (notPlantIdx >= 0 && pAll[notPlantIdx] >= T_NOT_PLANT) {
    return { ...base, status: 'not_a_leaf', confidence: Math.round(pAll[notPlantIdx] * 100), message: 'This does not look like a plant leaf. Take a close, well-lit photo of one affected leaf.' };
  }

  const pickedCrop = crop && CROPS[crop] ? crop : null;
  const unknownPlant = crop === 'other';
  // Restrict to the crop the user picked (big accuracy gain), else all leaf classes.
  const ids = all.filter((i) => i !== notPlantIdx && (!pickedCrop || cropOf(labels[i]) === pickedCrop));
  const p = softmax(avg, ids);
  const ranked = ids.slice().sort((a, b) => p[b] - p[a]);
  const top = ranked.slice(0, 3).map((i) => ({
    label: labels[i],
    crop: CROPS[cropOf(labels[i])]?.name || cropOf(labels[i]),
    disease: labels[i].endsWith('___healthy') ? 'Healthy' : (CLASSES[labels[i]]?.disease || labels[i]),
    confidence: Math.round(p[i] * 100),
  }));

  const groupP = {};
  for (const i of ids) groupP[groupOf(labels[i])] = (groupP[groupOf(labels[i])] || 0) + p[i];
  const [bestGroup, bestGroupP] = Object.entries(groupP).sort((a, b) => b[1] - a[1])[0];

  const best = ranked[0];
  if (!unknownPlant && p[best] >= T_DISEASE) {
    const label = labels[best];
    const healthy = label.endsWith('___healthy');
    const info = CLASSES[label] || {};
    const g = groupResult(healthy ? 'healthy' : info.group);
    if (info.extraTreatment) g.treatment = { ...g.treatment, organic: [info.extraTreatment, ...g.treatment.organic] };
    return {
      ...base,
      status: 'diagnosed',
      is_healthy: healthy,
      crop: cropInfo(cropOf(label)),
      disease: healthy ? null : info.disease,
      ...g,
      type: info.type || g.type,
      symptoms: info.symptoms || g.description,
      note: info.note || null,
      confidence: Math.round(p[best] * 100),
      top,
    };
  }

  if (bestGroupP >= T_GROUP) {
    return {
      ...base,
      status: 'symptom',
      is_healthy: bestGroup === 'healthy',
      crop: cropInfo(pickedCrop),
      disease: bestGroup === 'healthy' ? null : GROUPS[bestGroup].title,
      ...groupResult(bestGroup),
      symptoms: GROUPS[bestGroup].description,
      confidence: Math.round(bestGroupP * 100),
      top: unknownPlant ? [] : top,
    };
  }

  return {
    ...base,
    status: 'uncertain',
    is_healthy: false,
    crop: cropInfo(pickedCrop),
    disease: null,
    title: 'Not sure',
    message: 'We could not identify this confidently. Try a sharper photo of a single leaf in daylight, or book a Plant Doctor visit.',
    confidence: Math.round(bestGroupP * 100),
    top: unknownPlant ? [] : top,
  };
}

module.exports = { diagnose, supportedCrops, load };
