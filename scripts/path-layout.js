'use strict';

const path = require('path');

function resolveInputRoot(inputDir) {
  return path.resolve(inputDir);
}

function relativeFromInput(filePath, inputRoot) {
  return path.relative(resolveInputRoot(inputRoot), path.resolve(filePath));
}

/** Caminho relativo de saída sem extensão (espelha pastas do input). */
function ramlToOutputRel(filePath, inputRoot) {
  return relativeFromInput(filePath, inputRoot).replace(/\.raml$/i, '');
}

function outputFilePath(filePath, inputRoot, outputDir, ext) {
  const relOut = ramlToOutputRel(filePath, inputRoot);
  return path.join(path.resolve(outputDir), `${relOut}.${ext}`);
}

/** Pasta raiz de uma API externalizada (ex.: traits/foo ou bai-p-paymentexecution). */
function outputApiDir(filePath, inputRoot, outputDir) {
  return path.join(path.resolve(outputDir), ramlToOutputRel(filePath, inputRoot));
}

module.exports = {
  resolveInputRoot,
  relativeFromInput,
  ramlToOutputRel,
  outputFilePath,
  outputApiDir,
};
