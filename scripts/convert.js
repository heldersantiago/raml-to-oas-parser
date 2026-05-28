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
 *
 * Exemplos:
 *   node convert.js
 *   node convert.js --input ./src/apis --output ./dist/oas --format yaml
 *   node convert.js --file ./apis/orders.raml --validate
 */

'use strict';

const fs   = require('fs');
const path = require('path');

// ── Parsing de argumentos ────────────────────────────────────────────────────
const args = process.argv.slice(2);
const opts = {
  input:    getArg('--input',  './apis'),
  output:   getArg('--output', './output'),
  format:   getArg('--format', 'yaml'),
  validate: args.includes('--validate'),
  failFast: args.includes('--fail-fast'),
  singleFile: getArg('--file', null),
};

function getArg(flag, def) {
  const i = args.indexOf(flag);
  return i !== -1 && args[i + 1] ? args[i + 1] : def;
}

// ── Resultado acumulado ──────────────────────────────────────────────────────
const results = { success: [], warnings: [], failed: [] };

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
  console.log(`📝 Ficheiros encontrados: ${files.length}\n`);

  ensureDir(opts.output);

  for (const filePath of files) {
    await convertFile(wap, filePath);
    if (opts.failFast && results.failed.length > 0) break;
  }

  printSummary();
}

// ── Converte um único ficheiro ───────────────────────────────────────────────
async function convertFile(wap, filePath) {
  const abs  = path.resolve(filePath);
  const name = path.basename(filePath, '.raml');
  const ext  = opts.format === 'json' ? 'json' : 'yaml';
  const outFile = path.join(opts.output, `${name}.${ext}`);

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

    // 5. Persiste
    fs.writeFileSync(outFile, oasString, 'utf8');

    results.success.push(filePath);
    process.stdout.write(`✅  → ${path.relative(process.cwd(), outFile)}\n`);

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
        // ignora ficheiros que começam com _ (fragments/libraries auxiliares)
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

main().catch(err => {
  console.error('\n💥 Erro inesperado:', err.message);
  process.exit(1);
});
