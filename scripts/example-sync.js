#!/usr/bin/env node
/**
 * example-sync.js — Copia exemplos JSON do input RAML para oas-output e liga externalValue no OAS.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

const OAS_YAML_NAMES = new Set(['openapi.yaml', 'openapi.json']);
const SKIP_ZIP_NAMES = new Set(['.DS_Store', 'Thumbs.db']);

function findJsonExampleFiles(rootDir) {
  const absRoot = path.resolve(rootDir);
  const files = [];

  function walk(current) {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current)) {
      const full = path.join(current, entry);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        walk(full);
      } else if (entry.endsWith('.json') && full.includes(`${path.sep}examples${path.sep}`)) {
        files.push(full);
      }
    }
  }

  walk(absRoot);
  return files.sort();
}

function copyJsonExamples(inputDir, outputDir) {
  const copied = [];
  const inputRoot = path.resolve(inputDir);
  const outputRoot = path.resolve(outputDir);

  for (const src of findJsonExampleFiles(inputRoot)) {
    const rel = path.relative(inputRoot, src);
    const dest = path.join(outputRoot, rel);
    ensureDir(path.dirname(dest));
    fs.copyFileSync(src, dest);
    copied.push({
      source: toPosix(path.join(path.basename(inputRoot), rel)),
      output: toPosix(rel),
      dest,
    });
  }

  return copied;
}

function buildExampleIndex(copiedEntries) {
  const byFingerprint = new Map();

  for (const entry of copiedEntries) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(entry.dest, 'utf8'));
    } catch {
      continue;
    }
    const fp = fingerprint(parsed);
    if (!byFingerprint.has(fp)) {
      byFingerprint.set(fp, entry.output);
    }
  }

  return byFingerprint;
}

function externalizeInlineExamples(outputDir, copiedEntries) {
  const index = buildExampleIndex(copiedEntries);
  if (index.size === 0) return { patchedFiles: 0, patchedExamples: 0 };

  const outputRoot = path.resolve(outputDir);
  let patchedFiles = 0;
  let patchedExamples = 0;

  for (const filePath of findOasDocuments(outputRoot)) {
    const isJson = filePath.endsWith('.json');
    const doc = isJson
      ? JSON.parse(fs.readFileSync(filePath, 'utf8'))
      : yaml.load(fs.readFileSync(filePath, 'utf8'));

    if (!doc || typeof doc !== 'object') continue;

    const fileDir = path.dirname(filePath);
    const stats = patchDocumentExamples(doc, fileDir, outputRoot, index);
    if (stats.patched === 0) continue;

    const content = isJson
      ? JSON.stringify(doc, null, 2)
      : yaml.dump(doc, { noRefs: true, lineWidth: 120 });
    fs.writeFileSync(filePath, content, 'utf8');
    patchedFiles++;
    patchedExamples += stats.patched;
  }

  return { patchedFiles, patchedExamples };
}

function findOasDocuments(rootDir) {
  const files = [];
  const absRoot = path.resolve(rootDir);

  function walk(current) {
    for (const entry of fs.readdirSync(current)) {
      const full = path.join(current, entry);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        walk(full);
        continue;
      }
      if (
        OAS_YAML_NAMES.has(entry) ||
        (entry.endsWith('.yaml') && !entry.startsWith('.'))
      ) {
        files.push(full);
      }
    }
  }

  if (fs.existsSync(absRoot)) walk(absRoot);
  return files;
}

function patchDocumentExamples(doc, fileDir, outputRoot, index) {
  let patched = 0;

  walk(doc, (value, parent, key) => {
    if (key !== 'example' || !parent || value == null) return;
    if (typeof value === 'object' && value.externalValue) return;

    const parsed = parseExampleValue(value);
    if (!parsed) return;

    const relExample = index.get(fingerprint(parsed));
    if (!relExample) return;

    const exampleAbs = path.join(outputRoot, relExample);
    let externalValue = toPosix(path.relative(fileDir, exampleAbs));
    if (!externalValue.startsWith('.')) externalValue = `./${externalValue}`;

    parent[key] = { externalValue };
    patched++;
  });

  return { patched };
}

function parseExampleValue(value) {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value;
  }
  if (typeof value !== 'string') return null;

  const trimmed = value.trim();
  if (!trimmed) return null;

  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function writeExamplesManifest(outputDir, copiedEntries, patchStats) {
  const manifestPath = path.join(path.resolve(outputDir), 'examples-manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify({
    timestamp: new Date().toISOString(),
    count: copiedEntries.length,
    files: copiedEntries.map(e => ({ source: e.source, output: e.output })),
    externalized: patchStats,
  }, null, 2), 'utf8');
  return manifestPath;
}

function syncJsonExamples(inputDir, outputDir) {
  const copied = copyJsonExamples(inputDir, outputDir);
  const patchStats = externalizeInlineExamples(outputDir, copied);
  const manifestPath = writeExamplesManifest(outputDir, copied, patchStats);
  return { copied, patchStats, manifestPath };
}

function fingerprint(obj) {
  return JSON.stringify(sortKeys(obj));
}

function sortKeys(obj) {
  if (Array.isArray(obj)) return obj.map(sortKeys);
  if (obj && typeof obj === 'object') {
    return Object.fromEntries(
      Object.keys(obj).sort().map(k => [k, sortKeys(obj[k])])
    );
  }
  return obj;
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function walk(value, visitor, parent = null, key = null) {
  visitor(value, parent, key);
  if (Array.isArray(value)) {
    value.forEach((child, idx) => walk(child, visitor, value, idx));
    return;
  }
  if (value && typeof value === 'object') {
    Object.entries(value).forEach(([k, v]) => walk(v, visitor, value, k));
  }
}

function listZipEntries(inputDir) {
  return fs.readdirSync(path.resolve(inputDir)).filter(name => !SKIP_ZIP_NAMES.has(name));
}

module.exports = {
  findJsonExampleFiles,
  copyJsonExamples,
  syncJsonExamples,
  listZipEntries,
  SKIP_ZIP_NAMES,
};

if (require.main === module) {
  const args = process.argv.slice(2);
  function getArg(flag, def) {
    const i = args.indexOf(flag);
    return i !== -1 && args[i + 1] ? args[i + 1] : def;
  }

  const input = getArg('--input', './apis');
  const output = getArg('--output', './oas-output');
  const result = syncJsonExamples(input, output);
  console.log(JSON.stringify({
    copied: result.copied.length,
    manifest: result.manifestPath,
    ...result.patchStats,
  }, null, 2));
}
