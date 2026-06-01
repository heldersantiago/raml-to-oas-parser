#!/usr/bin/env node
/**
 * convert.js — Conversor RAML 1.0 → OAS 3.0 em lote
 *
 * Uso:
 *   node convert.js [opções]
 *
 * Opções:
 *   --input  <dir>    Directório com ficheiros .raml (default: ./apis)
 *   --output <dir>    Directório de output OAS (default: ./output)
 *   --format yaml|json  Formato de saída (default: yaml)
 *   --validate        Validar RAML antes de converter
 *   --fail-fast       Parar ao primeiro erro
 *   --file <path>     Converter um único ficheiro
 *   --no-externalize  Não extrair components para ficheiros externos
 *
 * Exemplos:
 *   node convert.js
 *   node convert.js --input ./src/apis --output ./dist/oas --format yaml
 *   node convert.js --file ./apis/orders.raml --validate
 */

'use strict';

const fs   = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const { externalizeSpec } = require('./oas-externalize');
const { resolveSecuritySchemes } = require('./security-schemes');
const { syncJsonExamples } = require('./example-sync');
const { outputFilePath, ramlToOutputRel } = require('./path-layout');
const {
  normalizeToOas3,
  finalizeOas3Document,
  validateOas3Document,
  fragmentTitleFromPath,
  schemaNameFromPath,
} = require('./oas-normalize');

// ── Parsing de argumentos ────────────────────────────────────────────────────
const args = process.argv.slice(2);
const opts = {
  input:    getArg('--input',  './apis'),
  output:   getArg('--output', './output'),
  format:   getArg('--format', 'yaml'),
  validate: args.includes('--validate'),
  failFast: args.includes('--fail-fast'),
  singleFile: getArg('--file', null),
  externalize: !args.includes('--no-externalize'),
};

function getArg(flag, def) {
  const i = args.indexOf(flag);
  return i !== -1 && args[i + 1] ? args[i + 1] : def;
}

// ── Resultado acumulado ──────────────────────────────────────────────────────
const results = { success: [], warnings: [], failed: [], skipped: [], examples: [] };

// ── Entry point ──────────────────────────────────────────────────────────────
async function main() {
  let wap;
  try {
    wap = require('webapi-parser').WebApiParser;
  } catch {
    console.error('\n❌  webapi-parser não encontrado.');
    console.error('   Instalar: npm install webapi-parser\n');
    process.exit(1);
  }

  console.log('\n══════════════════════════════════════════');
  console.log('  RAML → OAS 3.0 Converter');
  console.log('══════════════════════════════════════════\n');

  const files = opts.singleFile
    ? [opts.singleFile]
    : findRamlFiles(opts.input);

  if (files.length === 0) {
    console.warn(`⚠️  Nenhum ficheiro .raml encontrado em: ${opts.input}`);
    process.exit(0);
  }

  console.log(`📂 Input : ${opts.singleFile ? opts.singleFile : opts.input}`);
  console.log(`📁 Output: ${opts.output}`);
  console.log(`📄 Formato: ${opts.format.toUpperCase()}`);
  console.log(`🔍 Validação: ${opts.validate ? 'sim' : 'não'}`);
  console.log(`📦 Externalizar components: ${opts.externalize ? 'sim' : 'não'}`);
  console.log(`📝 Ficheiros encontrados: ${files.length}\n`);

  ensureDir(opts.output);

  for (const filePath of files) {
    await convertFile(wap, filePath);
    if (opts.failFast && results.failed.length > 0) break;
  }

  syncExamplesFromInput();

  printSummary();
}

function syncExamplesFromInput() {
  const exampleSync = syncJsonExamples(opts.input, opts.output);
  results.examples = exampleSync.copied.map(e => e.output);

  if (exampleSync.copied.length > 0) {
    console.log(
      `\n📎 Exemplos JSON: ${exampleSync.copied.length} ficheiro(s) copiado(s)` +
      `, ${exampleSync.patchStats.patchedExamples} referência(s) externalValue` +
      ` em ${exampleSync.patchStats.patchedFiles} documento(s)`
    );
    console.log(`   › Manifesto: ${path.relative(process.cwd(), exampleSync.manifestPath)}`);
  }
}

// ── Converte um único ficheiro ───────────────────────────────────────────────
async function convertFile(wap, filePath) {
  const abs = path.resolve(filePath);
  const ext = opts.format === 'json' ? 'json' : 'yaml';
  const outFile = outputFilePath(abs, opts.input, opts.output, ext);
  const apiRelDir = ramlToOutputRel(abs, opts.input);

  process.stdout.write(`⏳ ${path.relative(process.cwd(), abs)} ... `);

  try {
    // 1. Parse
    const model = await wap.raml10.parse(`file://${abs}`);

    // 2. Validação opcional
    if (opts.validate) {
      const report = await wap.raml10.validate(model);
      if (!report.conforms) {
        const msgs = extractValidationMessages(report);
        results.warnings.push({ file: filePath, messages: msgs });
        process.stdout.write('⚠️  avisos de validação\n');
        msgs.forEach(m => console.warn(`     › ${m}`));
      }
    }

    // 3. Resolve (expande libraries, fragments, traits, resourceTypes)
    const resolved = await wap.raml10.resolve(model);

    // 4. Gera OAS 3.0
    const oasString = await wap.oas30.generateString(resolved);

    // 5. Normaliza para OAS 3.0 (remove Swagger 2.0 / body RAML)
    let oasDoc = parseOasString(oasString);

    if (Array.isArray(oasDoc)) {
      results.skipped.push({ file: filePath, reason: 'output-not-oas' });
      process.stdout.write('⏭️  ignorado (output não é OAS)\n');
      return;
    }

    const normalized = normalizeToOas3(oasDoc, {
      title: fragmentTitleFromPath(abs),
      schemaName: schemaNameFromPath(abs),
      sourceRamlPath: abs,
      schemeComponentName: path.basename(abs, '.raml'),
    });

    if (normalized.skipped || !normalized.doc) {
      results.skipped.push({ file: filePath, reason: normalized.skipped || 'normalize-failed' });
      process.stdout.write(`⏭️  ignorado (${normalized.skipped || 'sem OAS 3.0'})\n`);
      return;
    }

    oasDoc = normalized.doc;

    const oas3Issues = validateOas3Document(oasDoc);
    if (oas3Issues.length > 0) {
      results.warnings.push({ file: filePath, oas3Issues });
    }

    // 6. Aplica reusabilidade (dedup para components/$ref)
    const securityStats = resolveSecuritySchemes(oasDoc, abs);
    const reuseStats = applyReusability(oasDoc);
    const lintStats = applyLintFixes(oasDoc);
    finalizeOas3Document(oasDoc);
    const normStats = normalized.stats;

    // 7. Persiste (APIs completas → pasta com components externos)
    if (opts.externalize && oasDoc.paths) {
      const extStats = externalizeSpec(oasDoc, {
        apiName: apiRelDir,
        outputDir: opts.output,
        format: opts.format,
      });
      results.success.push(filePath);
      process.stdout.write(
        `✅  → ${path.relative(process.cwd(), extStats.mainFile)} ` +
        `(reuse: ${reuseStats.replaced}, security: ${securityStats.added}, ` +
        `lint: ${lintStats.fixed}, oas3: swagger-${normStats.swaggerRemoved}/body-${normStats.bodyToContent}/sec-${normStats.securitySchemesNormalized}/amf-${normStats.amfFragmentTypeUpgraded || 0}, ` +
        `files: ${extStats.filesWritten}, shared: ${extStats.sharedRefs})\n`
      );
    } else {
      ensureDir(path.dirname(outFile));
      const outputString = serializeOas(oasDoc, opts.format);
      fs.writeFileSync(outFile, outputString, 'utf8');
      results.success.push(filePath);
      process.stdout.write(
        `✅  → ${path.relative(process.cwd(), outFile)} ` +
        `(reuse: ${reuseStats.replaced}, security: ${securityStats.added}, ` +
        `lint: ${lintStats.fixed}, oas3: swagger-${normStats.swaggerRemoved}/body-${normStats.bodyToContent}/amf-${normStats.amfFragmentTypeUpgraded || 0})\n`
      );
    }

  } catch (err) {
    results.failed.push({ file: filePath, error: err.message });
    process.stdout.write(`❌  ERRO\n`);
    console.error(`     › ${err.message}\n`);
  }
}

// ── Utilitários ──────────────────────────────────────────────────────────────
function findRamlFiles(dir) {
  if (!fs.existsSync(dir)) {
    console.error(`❌  Directório não encontrado: ${dir}`);
    process.exit(1);
  }
  const files = [];
  function walk(current) {
    for (const entry of fs.readdirSync(current)) {
      const full = path.join(current, entry);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        walk(full);
      } else if (entry.endsWith('.raml') && !entry.startsWith('_')) {
        // NamedExamples RAML: exemplos já sincronizados como JSON em examples/
        if (full.includes(`${path.sep}examples${path.sep}`)) continue;
        files.push(full);
      }
    }
  }
  walk(dir);
  return files;
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function extractValidationMessages(report) {
  try {
    const str = report.toString();
    return str.split('\n').filter(l => l.trim().length > 0).slice(0, 5);
  } catch {
    return ['Erro de validação (detalhes indisponíveis)'];
  }
}

function printSummary() {
  console.log('\n══════════════════════════════════════════');
  console.log('  Resumo da conversão');
  console.log('══════════════════════════════════════════');
  console.log(`  ✅ Sucesso  : ${results.success.length}`);
  console.log(`  📎 Exemplos : ${results.examples.length} JSON`);
  console.log(`  ⏭️  Ignorados: ${results.skipped.length}`);
  console.log(`  ⚠️  Avisos  : ${results.warnings.length}`);
  console.log(`  ❌ Falhas   : ${results.failed.length}`);

  if (results.failed.length > 0) {
    console.log('\n  Ficheiros com erro:');
    results.failed.forEach(f => {
      console.log(`    › ${f.file}`);
      console.log(`      ${f.error}`);
    });
  }

  // Escreve relatório JSON
  const reportPath = path.join(opts.output, 'conversion-report.json');
  fs.writeFileSync(reportPath, JSON.stringify({
    timestamp: new Date().toISOString(),
    options: opts,
    results,
  }, null, 2));
  console.log(`\n  📋 Relatório: ${reportPath}`);
  console.log('══════════════════════════════════════════\n');

  if (results.failed.length > 0) process.exit(1);
}

function serializeOas(doc, format) {
  if (format === 'json') {
    return JSON.stringify(doc, null, 2);
  }
  return yaml.dump(doc, { noRefs: true, lineWidth: 120 });
}

function parseOasString(oasString) {
  try {
    const parsed = JSON.parse(oasString);
    if (typeof parsed === 'string') {
      try {
        return JSON.parse(parsed);
      } catch {
        const nested = yaml.load(parsed);
        if (nested && typeof nested === 'object') return nested;
      }
    }
    return parsed;
  } catch {
    const fromYaml = yaml.load(oasString);
    if (fromYaml && typeof fromYaml === 'object') return fromYaml;
    throw new Error('Output OAS não está em JSON/YAML válido; não foi possível processar.');
  }
}

function applyReusability(spec) {
  if (!spec || typeof spec !== 'object') return { extracted: 0, replaced: 0 };

  spec.components = spec.components || {};
  spec.components.schemas = spec.components.schemas || {};
  spec.components.parameters = spec.components.parameters || {};
  spec.components.requestBodies = spec.components.requestBodies || {};
  spec.components.responses = spec.components.responses || {};

  let extracted = 0;
  let replaced = 0;

  // 1) schemas inline (request/response/parameters) -> components.schemas
  const schemaNodes = collectInlineSchemas(spec);
  const schemaResult = extractByFingerprint({
    entries: schemaNodes,
    target: spec.components.schemas,
    minRefs: 2,
    buildName: (node, idx) => {
      const preferred = sanitizeName(node.value.title);
      return preferred || `InlineSchema${idx}`;
    },
    makeRef: name => ({ $ref: `#/components/schemas/${name}` }),
  });
  extracted += schemaResult.extracted;
  replaced += schemaResult.replaced;

  // 2) parâmetros inline -> components.parameters
  const paramNodes = collectInlineParameters(spec);
  const paramResult = extractByFingerprint({
    entries: paramNodes,
    target: spec.components.parameters,
    minRefs: 2,
    buildName: (node, idx) => {
      const p = node.value || {};
      const base = sanitizeName(`${p.in || 'param'}-${p.name || 'unknown'}`);
      return base || `InlineParameter${idx}`;
    },
    makeRef: name => ({ $ref: `#/components/parameters/${name}` }),
  });
  extracted += paramResult.extracted;
  replaced += paramResult.replaced;

  // 3) request bodies inline -> components.requestBodies
  const requestBodyNodes = collectInlineRequestBodies(spec);
  const requestResult = extractByFingerprint({
    entries: requestBodyNodes,
    target: spec.components.requestBodies,
    minRefs: 2,
    buildName: (_node, idx) => `InlineRequestBody${idx}`,
    makeRef: name => ({ $ref: `#/components/requestBodies/${name}` }),
  });
  extracted += requestResult.extracted;
  replaced += requestResult.replaced;

  // 4) responses inline -> components.responses
  const responseNodes = collectInlineResponses(spec);
  const responseResult = extractByFingerprint({
    entries: responseNodes,
    target: spec.components.responses,
    minRefs: 2,
    buildName: (_node, idx) => `InlineResponse${idx}`,
    makeRef: name => ({ $ref: `#/components/responses/${name}` }),
  });
  extracted += responseResult.extracted;
  replaced += responseResult.replaced;

  return { extracted, replaced };
}

function applyLintFixes(spec) {
  let fixed = 0;
  fixed += fixServerVariableDefaults(spec);
  fixed += fixOperationIds(spec);
  return { fixed };
}

function fixServerVariableDefaults(spec) {
  let fixed = 0;

  for (const server of spec.servers || []) {
    for (const [name, variable] of Object.entries(server.variables || {})) {
      if (!Array.isArray(variable.enum) || variable.enum.length === 0) continue;

      const current = variable.default;
      if (current && variable.enum.includes(current)) continue;

      variable.default = pickServerVariableDefault(name, variable.enum);
      fixed++;
    }
  }

  return fixed;
}

function pickServerVariableDefault(name, enumValues) {
  if (name === 'env') {
    return enumValues.find(v => /dev/i.test(v)) || enumValues[0];
  }
  if (name === 'appName') {
    return enumValues.find(v => /-d$/i.test(v)) || enumValues[0];
  }
  return enumValues[0];
}

function fixOperationIds(spec) {
  let fixed = 0;
  const used = new Set();

  forEachOperation(spec, (opPath, method, op) => {
    const current = op.operationId;
    const valid = typeof current === 'string' && current.trim() && isValidOperationId(current);

    if (valid) {
      const unique = uniqueOperationId(current.trim(), used);
      if (unique !== current) {
        op.operationId = unique;
        fixed++;
      }
      return;
    }

    const generated = uniqueOperationId(
      sanitizeOperationId(current, opPath, method),
      used
    );
    op.operationId = generated;
    fixed++;
  });

  return fixed;
}

function isValidOperationId(id) {
  return /^[a-zA-Z0-9._-]+$/.test(id);
}

function sanitizeOperationId(id, opPath, method) {
  if (typeof id === 'string' && id.trim() && isValidOperationId(id.trim())) {
    return id.trim()[0].toLowerCase() + id.trim().slice(1);
  }

  if (typeof id === 'string' && id.trim()) {
    const words = id
      .replace(/[^a-zA-Z0-9]+/g, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean);

    if (words.length > 0) {
      const camel = words
        .map((word, index) => {
          const clean = word.replace(/[^a-zA-Z0-9]/g, '');
          if (!clean) return '';
          if (index === 0) return clean[0].toLowerCase() + clean.slice(1);
          return clean[0].toUpperCase() + clean.slice(1);
        })
        .join('');
      if (camel) return camel;
    }
  }

  return operationIdFromPath(opPath, method);
}

function operationIdFromPath(opPath, method) {
  const segments = opPath
    .split('/')
    .filter(Boolean)
    .map(segment => segment.replace(/[{}]/g, ''))
    .map(segment => sanitizeName(segment))
    .filter(Boolean);

  const body = segments.join('');
  const prefix = method.toLowerCase();
  if (!body) return `${prefix}Operation`;
  return prefix + body[0].toUpperCase() + body.slice(1);
}

function uniqueOperationId(base, used) {
  const initial = base || 'operation';
  if (!used.has(initial)) {
    used.add(initial);
    return initial;
  }

  let i = 2;
  while (used.has(`${initial}${i}`)) i++;
  const unique = `${initial}${i}`;
  used.add(unique);
  return unique;
}

function collectInlineSchemas(spec) {
  const nodes = [];

  walk(spec, (value, parent, key) => {
    if (!parent || key !== 'schema') return;
    if (!isInlineObject(value)) return;
    nodes.push({ parent, key, value });
  });

  return nodes;
}

function collectInlineParameters(spec) {
  const nodes = [];
  forEachOperation(spec, (_opPath, _method, op, pathItem) => {
    (pathItem.parameters || []).forEach((p, idx) => {
      if (isInlineObject(p)) nodes.push({ parent: pathItem.parameters, key: idx, value: p });
    });
    (op.parameters || []).forEach((p, idx) => {
      if (isInlineObject(p)) nodes.push({ parent: op.parameters, key: idx, value: p });
    });
  });
  return nodes;
}

function collectInlineRequestBodies(spec) {
  const nodes = [];
  forEachOperation(spec, (_opPath, _method, op) => {
    if (isInlineObject(op.requestBody)) {
      nodes.push({ parent: op, key: 'requestBody', value: op.requestBody });
    }
  });
  return nodes;
}

function collectInlineResponses(spec) {
  const nodes = [];
  forEachOperation(spec, (_opPath, _method, op) => {
    Object.entries(op.responses || {}).forEach(([status, response]) => {
      if (isInlineObject(response)) {
        nodes.push({ parent: op.responses, key: status, value: response });
      }
    });
  });
  return nodes;
}

function extractByFingerprint({ entries, target, minRefs, buildName, makeRef }) {
  const map = new Map();
  const existingNames = new Set(Object.keys(target));
  let extracted = 0;
  let replaced = 0;
  let nameIndex = 1;

  entries.forEach(entry => {
    const fp = fingerprint(entry.value);
    if (!map.has(fp)) map.set(fp, []);
    map.get(fp).push(entry);
  });

  for (const group of map.values()) {
    if (group.length < minRefs) continue;

    const sample = group[0];
    const preferred = buildName(sample, nameIndex++);
    const name = uniqueName(preferred, existingNames);
    existingNames.add(name);
    target[name] = deepClone(sample.value);
    extracted++;

    group.forEach(node => {
      node.parent[node.key] = makeRef(name);
      replaced++;
    });
  }

  return { extracted, replaced };
}

function forEachOperation(spec, fn) {
  const methods = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace'];
  for (const [opPath, pathItem] of Object.entries(spec.paths || {})) {
    for (const method of methods) {
      const op = pathItem[method];
      if (op) fn(opPath, method, op, pathItem);
    }
  }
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

function isInlineObject(obj) {
  return Boolean(obj && typeof obj === 'object' && !Array.isArray(obj) && !obj.$ref);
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

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function sanitizeName(str) {
  if (!str || typeof str !== 'string') return '';
  const clean = str
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .map((w, i) => (i === 0 ? w : w[0].toUpperCase() + w.slice(1)))
    .join('');
  if (!clean) return '';
  return clean[0].toUpperCase() + clean.slice(1);
}

function uniqueName(base, existing) {
  const initial = base || 'InlineComponent';
  if (!existing.has(initial)) return initial;
  let i = 2;
  while (existing.has(`${initial}${i}`)) i++;
  return `${initial}${i}`;
}

main().catch(err => {
  console.error('\n💥 Erro inesperado:', err.message);
  process.exit(1);
});
