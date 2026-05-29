'use strict';

const fs = require('fs');
const path = require('path');

/**
 * webapi-parser copies securedBy into operation.security but often omits
 * components.securitySchemes (especially for library-qualified names).
 */
function resolveSecuritySchemes(spec, sourceRamlPath) {
  if (!spec || typeof spec !== 'object') return { added: 0 };

  const used = collectUsedSecuritySchemeNames(spec);
  if (used.size === 0) return { added: 0 };

  spec.components = spec.components || {};
  spec.components.securitySchemes = spec.components.securitySchemes || {};

  const librarySchemeFiles = sourceRamlPath
    ? loadLibrarySecuritySchemeFiles(sourceRamlPath)
    : {};

  let added = 0;
  for (const name of used) {
    if (spec.components.securitySchemes[name]) continue;

    const ramlFile = librarySchemeFiles[name];
    if (ramlFile && fs.existsSync(ramlFile)) {
      spec.components.securitySchemes[name] = ramlSecuritySchemeToOas(
        fs.readFileSync(ramlFile, 'utf8')
      );
      added++;
      continue;
    }

    const fallback = lookupFallbackScheme(name);
    if (fallback) {
      spec.components.securitySchemes[name] = fallback;
      added++;
    }
  }

  return { added };
}

function collectUsedSecuritySchemeNames(spec) {
  const names = new Set();

  const addFromList = list => {
    (list || []).forEach(req => {
      if (!req || typeof req !== 'object') return;
      Object.keys(req).forEach(key => names.add(key));
    });
  };

  addFromList(spec.security);

  const methods = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace'];
  for (const pathItem of Object.values(spec.paths || {})) {
    for (const method of methods) {
      addFromList(pathItem[method]?.security);
    }
  }

  return names;
}

function loadLibrarySecuritySchemeFiles(sourceRamlPath) {
  const apiDir = path.dirname(sourceRamlPath);
  const mainContent = fs.readFileSync(sourceRamlPath, 'utf8');
  const uses = parseUsesBlock(mainContent);
  const schemeFiles = {};

  for (const [alias, libRef] of Object.entries(uses)) {
    const libPath = path.join(apiDir, libRef.replace(/^\//, ''));
    if (!fs.existsSync(libPath)) continue;

    const libContent = fs.readFileSync(libPath, 'utf8');
    const libDir = path.dirname(libPath);
    const schemes = parseLibrarySecuritySchemes(libContent, libDir);

    for (const [schemeKey, schemeFile] of Object.entries(schemes)) {
      schemeFiles[`${alias}.${schemeKey}`] = schemeFile;
    }
  }

  return schemeFiles;
}

function parseUsesBlock(content) {
  const uses = {};
  const match = content.match(/^uses:\s*\n((?:[ \t]+.+\n)+)/m);
  if (!match) return uses;

  for (const line of match[1].split('\n')) {
    const item = line.match(/^[ \t]+([\w-]+):\s+(\S+)/);
    if (item) uses[item[1]] = item[2];
  }
  return uses;
}

function parseLibrarySecuritySchemes(libraryContent, libraryDir) {
  const schemes = {};
  const match = libraryContent.match(/^securitySchemes:\s*\n((?:[ \t]+.+\n)+)/m);
  if (!match) return schemes;

  for (const line of match[1].split('\n')) {
    const item = line.match(/^[ \t]+([\w-]+):\s*!include\s+(\S+)/);
    if (item) schemes[item[1]] = path.join(libraryDir, item[2]);
  }
  return schemes;
}

function ramlSecuritySchemeToOas(ramlContent) {
  const description = readScalar(ramlContent, 'description');
  const headers = parseDescribedByHeaders(ramlContent);
  const headerNames = Object.keys(headers);

  if (headerNames.length === 0) {
    return {
      type: 'apiKey',
      in: 'header',
      name: 'Authorization',
      description: description || 'API key authentication',
    };
  }

  const extraHeaders = headerNames.slice(1);
  const fullDescription = [
    description,
    extraHeaders.length
      ? `Also required header(s): ${extraHeaders.join(', ')}.`
      : null,
  ]
    .filter(Boolean)
    .join(' ');

  return {
    type: 'apiKey',
    in: 'header',
    name: headerNames[0],
    description: fullDescription || headers[headerNames[0]].description,
  };
}

function parseDescribedByHeaders(ramlContent) {
  const headers = {};
  const lines = ramlContent.split('\n');
  let inHeaders = false;

  for (const line of lines) {
    if (/^\s+headers:\s*$/.test(line)) {
      inHeaders = true;
      continue;
    }
    if (!inHeaders) continue;

    // Sibling of headers: (e.g. responses:) ends the headers block
    if (/^\s{6}\w+:/.test(line) && !/^\s{8}/.test(line)) break;

    const nameMatch = line.match(/^\s{8}(\w+):\s*$/);
    if (nameMatch) {
      headers[nameMatch[1]] = {};
      continue;
    }

    const current = Object.keys(headers).pop();
    if (!current) continue;
    const desc = line.match(/^\s{10}description:\s*(.+)/);
    if (desc) headers[current].description = desc[1].trim();
  }

  return headers;
}

function readScalar(content, key) {
  const match = content.match(new RegExp(`^\\s*${key}:\\s*(.+)`, 'm'));
  return match ? match[1].trim() : '';
}

function lookupFallbackScheme(name) {
  const short = name.includes('.') ? name.split('.').pop() : name;
  return FALLBACK_SECURITY_SCHEMES[name] || FALLBACK_SECURITY_SCHEMES[short] || null;
}

const FALLBACK_SECURITY_SCHEMES = {
  'client-id-scheme': {
    type: 'apiKey',
    in: 'header',
    name: 'AppID',
    description:
      'Client identification via AppID and AppToken headers (common-traits-library client-id-scheme).',
  },
};

module.exports = {
  resolveSecuritySchemes,
  collectUsedSecuritySchemeNames,
  ramlSecuritySchemeToOas,
};
