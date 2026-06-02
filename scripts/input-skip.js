'use strict';

const path = require('path');

/**
 * Pastas de dependências Anypoint Exchange (bibliotecas partilhadas).
 * Não devem ser convertidas para OAS — só servem de resolução no RAML da API.
 */
const SKIP_DIR_NAMES = new Set([
  'exchange_modules',
  'exchanges_modules',
  '.exchange_modules_tmp',
]);

function isSkippedDirName(name) {
  return SKIP_DIR_NAMES.has(name);
}

/** true se algum segmento do caminho for uma pasta ignorada */
function isUnderSkippedPath(filePath) {
  const parts = path.normalize(path.resolve(filePath)).split(path.sep);
  return parts.some(part => SKIP_DIR_NAMES.has(part));
}

module.exports = {
  SKIP_DIR_NAMES,
  isSkippedDirName,
  isUnderSkippedPath,
};
