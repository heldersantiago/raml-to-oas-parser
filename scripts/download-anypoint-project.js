#!/usr/bin/env node
/**
 * download-anypoint-project.js — Descarrega um projecto do Anypoint Design Center
 *
 * Uso:
 *   node scripts/download-anypoint-project.js --project-id <uuid> [opções]
 *
 * Opções:
 *   --project-id <id>       ID do projecto (obrigatório)
 *   --branch <name>         Branch do projecto (default: master)
 *   --output <dir>          Directório de destino (default: ./apis)
 *   --prefix <path>         Só descarregar ficheiros com este prefixo (ex: oas-output/)
 *   --region <region>       Região Anypoint (default: eu1)
 *   --token <token>         Bearer token (ou env ANYPOINT_TOKEN)
 *   --owner-id <id>         Header x-owner-id (ou env ANYPOINT_OWNER_ID)
 *   --organization-id <id>  Header x-organization-id (ou env ANYPOINT_ORGANIZATION_ID)
 *   --no-parse              Não validar YAML/JSON após descarregar
 *   --fail-fast             Parar ao primeiro erro de download ou parse
 *
 * Exemplo:
 *   cp .env.example .env   # preencher credenciais
 *   node scripts/download-anypoint-project.js --project-id abc-123 --prefix oas-output/
 */

'use strict';

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const {
  loadEnvFile,
  getArg,
  buildAnypointHeaders,
  apiBaseUrl,
} = require('./anypoint-common');

loadEnvFile(path.join(__dirname, '..', '.env'));

const args = process.argv.slice(2);
const opts = {
  projectId: getArg(args, '--project-id', process.env.ANYPOINT_PROJECT_ID || null),
  branch: getArg(args, '--branch', process.env.ANYPOINT_BRANCH || 'master'),
  output: getArg(args, '--output', process.env.ANYPOINT_OUTPUT || './apis'),
  prefix: getArg(args, '--prefix', null),
  region: getArg(args, '--region', process.env.ANYPOINT_REGION || 'eu1'),
  token: getArg(args, '--token', process.env.ANYPOINT_TOKEN),
  ownerId: getArg(args, '--owner-id', process.env.ANYPOINT_OWNER_ID),
  organizationId: getArg(args, '--organization-id', process.env.ANYPOINT_ORGANIZATION_ID),
  parse: !args.includes('--no-parse'),
  failFast: args.includes('--fail-fast'),
};

const PARSE_EXTENSIONS = new Set(['.yaml', '.yml', '.json']);
const DOWNLOAD_CONCURRENCY = 8;

function buildHeaders() {
  return buildAnypointHeaders({
    token: opts.token,
    ownerId: opts.ownerId,
    organizationId: opts.organizationId,
  });
}

function projectApiBaseUrl() {
  return apiBaseUrl(opts.region);
}

function encodeFilePath(filePath) {
  return encodeURIComponent(filePath);
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

async function apiFetch(url) {
  const response = await fetch(url, { headers: buildHeaders() });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`${response.status} ${response.statusText} — ${url}${body ? `\n${body.slice(0, 300)}` : ''}`);
  }
  return response;
}

async function listProjectFiles() {
  const url = `${projectApiBaseUrl()}/projects/${opts.projectId}/branches/${encodeURIComponent(opts.branch)}/files`;
  const response = await apiFetch(url);
  const entries = await response.json();

  if (!Array.isArray(entries)) {
    throw new Error('Resposta inesperada da listagem de ficheiros (esperado array JSON).');
  }

  return entries.filter(entry => {
    if (entry.type !== 'FILE') return false;
    if (!opts.prefix) return true;
    const normalizedPrefix = opts.prefix.endsWith('/') ? opts.prefix : `${opts.prefix}/`;
    return entry.path === opts.prefix.replace(/\/$/, '') || entry.path.startsWith(normalizedPrefix);
  });
}

async function downloadFileContent(filePath) {
  const url = `${projectApiBaseUrl()}/projects/${opts.projectId}/branches/${encodeURIComponent(opts.branch)}/files/${encodeFilePath(filePath)}`;
  const response = await apiFetch(url);
  const raw = await response.text();

  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed === 'string') return parsed;
  } catch {
    // conteúdo em texto plano
  }

  return raw;
}

async function runPool(items, worker, concurrency) {
  const results = [];
  let index = 0;

  async function next() {
    while (index < items.length) {
      const current = index++;
      results[current] = await worker(items[current], current);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => next());
  await Promise.all(workers);
  return results;
}

function parseDownloadedFile(absPath) {
  const ext = path.extname(absPath).toLowerCase();
  if (!PARSE_EXTENSIONS.has(ext)) {
    return { file: absPath, skipped: true };
  }

  const content = fs.readFileSync(absPath, 'utf8');
  if (!content.trim()) {
    return { file: absPath, empty: true };
  }

  if (ext === '.json') {
    const doc = JSON.parse(content);
    return validateOpenApiIfApplicable(absPath, doc, 'json');
  }

  const doc = yaml.load(content);
  return validateOpenApiIfApplicable(absPath, doc, 'yaml');
}

function validateOpenApiIfApplicable(absPath, doc, kind) {
  if (path.basename(absPath) !== 'openapi.yaml' && path.basename(absPath) !== 'openapi.json') {
    return { file: absPath, kind };
  }

  if (!doc || typeof doc !== 'object') {
    throw new Error('Documento OpenAPI inválido.');
  }
  if (!doc.openapi) {
    throw new Error('Campo "openapi" em falta.');
  }
  if (!doc.info || !doc.info.title) {
    throw new Error('Campo "info.title" em falta.');
  }

  return {
    file: absPath,
    kind,
    openapi: doc.openapi,
    title: doc.info.title,
    paths: doc.paths ? Object.keys(doc.paths).length : 0,
  };
}

function findOpenApiFiles(rootDir, files) {
  return files
    .map(entry => path.join(rootDir, entry.path))
    .filter(abs => path.basename(abs) === 'openapi.yaml');
}

async function main() {
  if (!opts.projectId) {
    console.error('\n❌  --project-id é obrigatório.\n');
    process.exit(1);
  }

  console.log('\n══════════════════════════════════════════');
  console.log('  Anypoint Design Center — Download');
  console.log('══════════════════════════════════════════\n');
  console.log(`📦 Project ID : ${opts.projectId}`);
  console.log(`🌿 Branch     : ${opts.branch}`);
  console.log(`📁 Output     : ${path.resolve(opts.output)}`);
  if (opts.prefix) console.log(`🔎 Prefix     : ${opts.prefix}`);
  console.log('');

  const outputRoot = path.resolve(opts.output);
  ensureDir(outputRoot);

  const entries = await listProjectFiles();
  if (entries.length === 0) {
    console.warn('⚠️  Nenhum ficheiro encontrado para descarregar.');
    process.exit(0);
  }

  console.log(`📝 Ficheiros a descarregar: ${entries.length}\n`);

  const downloaded = [];
  const failed = [];

  await runPool(entries, async (entry) => {
    const relPath = entry.path;
    const absPath = path.join(outputRoot, relPath);
    process.stdout.write(`⬇️  ${relPath} ... `);

    try {
      const content = await downloadFileContent(relPath);
      ensureDir(path.dirname(absPath));
      fs.writeFileSync(absPath, content, 'utf8');
      downloaded.push({ path: relPath, absPath });
      process.stdout.write('✅\n');
    } catch (err) {
      failed.push({ path: relPath, error: err.message });
      process.stdout.write('❌\n');
      console.error(`     › ${err.message}`);
      if (opts.failFast) throw err;
    }
  }, DOWNLOAD_CONCURRENCY);

  console.log('\n══════════════════════════════════════════');
  console.log('  Resumo do download');
  console.log('══════════════════════════════════════════');
  console.log(`  ✅ Descarregados : ${downloaded.length}`);
  console.log(`  ❌ Falhas        : ${failed.length}`);

  const parseResults = { ok: [], failed: [], skipped: [], empty: [] };

  if (opts.parse && downloaded.length > 0) {
    console.log('\n🔍 A validar ficheiros YAML/JSON...\n');

    for (const item of downloaded) {
      process.stdout.write(`📄 ${item.path} ... `);
      try {
        const result = parseDownloadedFile(item.absPath);
        if (result.skipped) {
          parseResults.skipped.push(item.path);
          process.stdout.write('⏭️  ignorado\n');
        } else if (result.empty) {
          parseResults.empty.push(item.path);
          process.stdout.write('⚠️  vazio\n');
        } else {
          parseResults.ok.push(item.path);
          const extra = result.openapi
            ? ` (${result.openapi}, ${result.paths} paths)`
            : '';
          process.stdout.write(`✅ ${result.kind}${extra}\n`);
        }
      } catch (err) {
        parseResults.failed.push({ path: item.path, error: err.message });
        process.stdout.write('❌\n');
        console.error(`     › ${err.message}`);
        if (opts.failFast) break;
      }
    }

    const openApiFiles = findOpenApiFiles(outputRoot, downloaded);
    if (openApiFiles.length > 0) {
      console.log('\n📘 openapi.yaml encontrados:');
      openApiFiles.forEach(f => console.log(`   › ${path.relative(outputRoot, f)}`));
    }
  }

  const reportPath = path.join(outputRoot, 'anypoint-download-report.json');
  fs.writeFileSync(reportPath, JSON.stringify({
    timestamp: new Date().toISOString(),
    projectId: opts.projectId,
    branch: opts.branch,
    prefix: opts.prefix,
    downloaded: downloaded.map(d => d.path),
    downloadFailed: failed,
    parse: parseResults,
    openApiFiles: findOpenApiFiles(outputRoot, downloaded).map(f => path.relative(outputRoot, f)),
  }, null, 2));

  console.log(`\n📋 Relatório: ${reportPath}`);
  console.log('══════════════════════════════════════════\n');

  if (failed.length > 0 || parseResults.failed.length > 0) {
    process.exit(1);
  }
}

main().catch(err => {
  console.error('\n💥 Erro inesperado:', err.message);
  process.exit(1);
});
