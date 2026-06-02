#!/usr/bin/env node
/**
 * example-sync.js — Copia exemplos JSON do input RAML para oas-output e liga externalValue no OAS.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const { getArg } = require('./anypoint-common');
const { ensureDir, toPosix, walkFiles, listZipEntries, SKIP_ZIP_NAMES } = require('./fs-utils');
const { isSkippedDirName } = require('./input-skip');
const { walk, fingerprint } = require('./object-utils');

const OAS_YAML_NAMES = new Set(['openapi.yaml', 'openapi.json']);

function findJsonExampleFiles(rootDir) {
  return walkFiles(rootDir, {
    shouldSkipDir: (name) => isSkippedDirName(name),
    testFile: (entry, full) =>
      entry.endsWith('.json') && full.includes(`${path.sep}examples${path.sep}`),
  }).sort();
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
  return walkFiles(rootDir, {
    shouldSkipDir: (name) => isSkippedDirName(name),
    testFile: (entry) =>
      OAS_YAML_NAMES.has(entry) ||
      (entry.endsWith('.yaml') && !entry.startsWith('.')),
  });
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

module.exports = {
  findJsonExampleFiles,
  copyJsonExamples,
  syncJsonExamples,
  listZipEntries,
  SKIP_ZIP_NAMES,
};

if (require.main === module) {
  const args = process.argv.slice(2);
  const input = getArg(args, '--input', './apis');
  const output = getArg(args, '--output', './oas-output');
  const result = syncJsonExamples(input, output);
  console.log(JSON.stringify({
    copied: result.copied.length,
    manifest: result.manifestPath,
    ...result.patchStats,
  }, null, 2));
}
