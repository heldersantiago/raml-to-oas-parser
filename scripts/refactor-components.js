#!/usr/bin/env node
/**
 * refactor-components.js
 *
 * Problema: os converters "achatam" traits RAML — parâmetros reutilizáveis
 * ficam duplicados inline em cada endpoint. Este script detecta grupos de
 * parâmetros idênticos no output OAS e extrai-os para components/parameters,
 * substituindo inline por $ref.
 *
 * Uso:
 *   node refactor-components.js --file ./output/orders.oas3.yaml
 *   node refactor-components.js --input ./output --dry-run
 *
 * Opções:
 *   --file   <path>  Processar um único ficheiro OAS
 *   --input  <dir>   Processar todos os .yaml/.json em directório (default: ./output)
 *   --dry-run        Mostrar o que seria alterado sem escrever ficheiros
 *   --min-refs <n>   Mínimo de aparições para extrair (default: 2)
 */

'use strict';

const fs   = require('fs');
const path = require('path');
const yaml = require('js-yaml');     // npm install js-yaml

const args = process.argv.slice(2);
const opts = {
  singleFile: getArg('--file', null),
  input:      getArg('--input', './output'),
  dryRun:     args.includes('--dry-run'),
  minRefs:    parseInt(getArg('--min-refs', '2'), 10),
};

function getArg(flag, def) {
  const i = args.indexOf(flag);
  return i !== -1 && args[i + 1] ? args[i + 1] : def;
}

// ── Entry point ──────────────────────────────────────────────────────────────
async function main() {
  try { require('js-yaml'); } catch {
    console.error('❌  js-yaml não encontrado. Instalar: npm install js-yaml');
    process.exit(1);
  }

  console.log('\n══════════════════════════════════════════');
  console.log('  OAS Components Refactor');
  console.log(`  ${opts.dryRun ? '[DRY RUN — sem escrita]' : '[MODO ESCRITA]'}`);
  console.log('══════════════════════════════════════════\n');

  const files = opts.singleFile
    ? [opts.singleFile]
    : findOasFiles(opts.input);

  for (const f of files) {
    console.log(`\n📄 ${path.relative(process.cwd(), f)}`);
    processFile(f);
  }
}

// ── Processamento de um ficheiro ─────────────────────────────────────────────
function processFile(filePath) {
  const content  = fs.readFileSync(filePath, 'utf8');
  const isJson   = filePath.endsWith('.json');
  let   spec;

  try {
    spec = isJson ? JSON.parse(content) : yaml.load(content);
  } catch (e) {
    console.error(`  ❌ Erro ao parsear: ${e.message}`);
    return;
  }

  if (!spec.paths) {
    console.log('  ⏭  Sem paths — ignorado.');
    return;
  }

  // 1. Garantir components/parameters
  spec.components        = spec.components        || {};
  spec.components.parameters = spec.components.parameters || {};
  spec.components.responses  = spec.components.responses  || {};
  spec.components.headers    = spec.components.headers    || {};

  const stats = { extracted: 0, replaced: 0 };

  // 2. Detectar e extrair parâmetros duplicados
  stats.extracted += extractDuplicateParameters(spec, opts.minRefs);

  // 3. Detectar e extrair headers comuns em responses
  stats.extracted += extractDuplicateResponseHeaders(spec, opts.minRefs);

  console.log(`  ✅ Grupos extraídos : ${stats.extracted}`);

  if (stats.extracted === 0) {
    console.log('  ℹ️  Nenhuma duplicação encontrada acima do limiar.');
    return;
  }

  if (!opts.dryRun) {
    const out = isJson
      ? JSON.stringify(spec, null, 2)
      : yaml.dump(spec, { noRefs: true, lineWidth: 120 });
    fs.writeFileSync(filePath, out, 'utf8');
    console.log('  💾 Ficheiro actualizado.');
  } else {
    console.log('  [dry-run] Ficheiro NÃO foi escrito.');
  }
}

// ── Extracção de parâmetros duplicados ───────────────────────────────────────
function extractDuplicateParameters(spec, minRefs) {
  // Recolher todos os parâmetros inline (não $ref)
  const paramMap = {}; // key (fingerprint) → { param, paths: [] }

  forEachOperation(spec, (opPath, method, op) => {
    (op.parameters || []).forEach((p, idx) => {
      if (p.$ref) return; // já é uma referência
      const fp = fingerprint(p);
      if (!paramMap[fp]) paramMap[fp] = { param: p, locations: [] };
      paramMap[fp].locations.push({ opPath, method, idx });
    });
  });

  let extracted = 0;

  for (const [fp, entry] of Object.entries(paramMap)) {
    if (entry.locations.length < minRefs) continue;

    // Gerar nome do componente
    const compName = parameterComponentName(entry.param);
    if (spec.components.parameters[compName]) continue; // já existe

    // Registar no components
    spec.components.parameters[compName] = entry.param;
    console.log(`  + components/parameters/${compName} (${entry.locations.length}x)`);

    // Substituir inline por $ref
    entry.locations.forEach(({ opPath, method, idx }) => {
      const op = spec.paths[opPath][method];
      op.parameters[idx] = { $ref: `#/components/parameters/${compName}` };
    });

    extracted++;
  }

  // Remover parâmetros nulos/vazios nas operações após substituição
  forEachOperation(spec, (opPath, method, op) => {
    if (op.parameters) {
      op.parameters = op.parameters.filter(Boolean);
      if (op.parameters.length === 0) delete op.parameters;
    }
  });

  return extracted;
}

// ── Extracção de headers duplicados em responses ──────────────────────────────
function extractDuplicateResponseHeaders(spec, minRefs) {
  const headerMap = {};

  forEachOperation(spec, (opPath, method, op) => {
    Object.entries(op.responses || {}).forEach(([status, resp]) => {
      Object.entries(resp.headers || {}).forEach(([hName, hDef]) => {
        if (hDef.$ref) return;
        const fp = hName + '::' + fingerprint(hDef);
        if (!headerMap[fp]) headerMap[fp] = { name: hName, def: hDef, locs: [] };
        headerMap[fp].locs.push({ opPath, method, status, hName });
      });
    });
  });

  let extracted = 0;

  for (const [, entry] of Object.entries(headerMap)) {
    if (entry.locs.length < minRefs) continue;
    const compName = toPascalCase(entry.name);
    if (spec.components.headers[compName]) continue;

    spec.components.headers[compName] = entry.def;
    console.log(`  + components/headers/${compName} (${entry.locs.length}x)`);

    entry.locs.forEach(({ opPath, method, status, hName }) => {
      spec.paths[opPath][method].responses[status].headers[hName] =
        { $ref: `#/components/headers/${compName}` };
    });

    extracted++;
  }

  return extracted;
}

// ── Helpers ──────────────────────────────────────────────────────────────────
function forEachOperation(spec, fn) {
  const HTTP_METHODS = ['get','post','put','patch','delete','head','options','trace'];
  for (const [opPath, pathItem] of Object.entries(spec.paths || {})) {
    for (const method of HTTP_METHODS) {
      const op = pathItem[method];
      if (op) fn(opPath, method, op);
    }
  }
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

function parameterComponentName(p) {
  const base = toPascalCase(`${p.in || 'param'}-${p.name || 'unknown'}`);
  return base;
}

function toPascalCase(str) {
  return str
    .replace(/[^a-zA-Z0-9]+(.)/g, (_, c) => c.toUpperCase())
    .replace(/^(.)/, c => c.toUpperCase());
}

function findOasFiles(dir) {
  if (!fs.existsSync(dir)) {
    console.error(`❌  Directório não encontrado: ${dir}`); process.exit(1);
  }
  const files = [];

  function walk(current) {
    for (const entry of fs.readdirSync(current)) {
      const full = path.join(current, entry);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        if (entry === '_shared' || entry === 'components') continue;
        walk(full);
      } else if (
        (entry === 'openapi.yaml' || entry === 'openapi.json') ||
        ((entry.endsWith('.yaml') || entry.endsWith('.json')) &&
          !entry.startsWith('conversion-report') &&
          !full.includes(`${path.sep}components${path.sep}`))
      ) {
        files.push(full);
      }
    }
  }

  walk(dir);
  return files;
}

main().catch(err => {
  console.error('\n💥 Erro:', err.message);
  process.exit(1);
});
