'use strict';

const fs = require('fs');
const path = require('path');
const { isSkippedDirName } = require('./input-skip');

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

/**
 * Percorre uma árvore de ficheiros e devolve caminhos absolutos que passam testFile.
 * @param {string} rootDir
 * @param {{ onMissingRoot?: 'exit'|'empty', shouldSkipDir?: (name: string, fullPath: string) => boolean, testFile?: (name: string, fullPath: string) => boolean }} options
 */
function walkFiles(rootDir, options = {}) {
  const {
    onMissingRoot = 'empty',
    shouldSkipDir = (name) => isSkippedDirName(name),
    testFile = () => false,
  } = options;

  const absRoot = path.resolve(rootDir);
  if (!fs.existsSync(absRoot)) {
    if (onMissingRoot === 'exit') {
      console.error(`❌  Directório não encontrado: ${rootDir}`);
      process.exit(1);
    }
    return [];
  }

  const files = [];

  function walk(current) {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current)) {
      const full = path.join(current, entry);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        if (shouldSkipDir(entry, full)) continue;
        walk(full);
      } else if (testFile(entry, full)) {
        files.push(full);
      }
    }
  }

  walk(absRoot);
  return files;
}

function findRamlFiles(dir) {
  return walkFiles(dir, {
    onMissingRoot: 'exit',
    shouldSkipDir: (name) => isSkippedDirName(name),
    testFile: (entry, full) =>
      entry.endsWith('.raml') &&
      !entry.startsWith('_') &&
      !full.includes(`${path.sep}examples${path.sep}`),
  });
}

const SKIP_ZIP_NAMES = new Set(['.DS_Store', 'Thumbs.db']);

function listZipEntries(inputDir) {
  return fs.readdirSync(path.resolve(inputDir)).filter(
    name => !SKIP_ZIP_NAMES.has(name) && !isSkippedDirName(name),
  );
}

module.exports = {
  ensureDir,
  toPosix,
  walkFiles,
  findRamlFiles,
  listZipEntries,
  SKIP_ZIP_NAMES,
};
