#!/usr/bin/env node
/**
 * upload-anypoint-project.js — Comprime oas-output e importa no Anypoint Design Center
 *
 * Uso:
 *   node scripts/upload-anypoint-project.js [opções]
 *
 * Opções:
 *   --input <dir>         Directório a comprimir (default: ./oas-output)
 *   --zip <path>          Caminho do ZIP gerado (default: ./oas-output.zip)
 *   --name <name>         Nome do projecto no Design Center (ou env ANYPOINT_IMPORT_NAME)
 *   --description <text>  Descrição do projecto (ou env ANYPOINT_IMPORT_DESCRIPTION)
 *   --type <type>         Tipo de importação (default: oas)
 *   --region <region>     Região Anypoint (default: eu1)
 *   --token <token>       Bearer token (ou env ANYPOINT_TOKEN)
 *   --owner-id <id>       Header x-owner-id (ou env ANYPOINT_OWNER_ID)
 *   --organization-id <id> Header x-organization-id (ou env ANYPOINT_ORGANIZATION_ID)
 *   --skip-zip            Usar ZIP existente em --zip, sem recomprimir
 *
 * Exemplo:
 *   node scripts/upload-anypoint-project.js --name poc-test-2
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  loadEnvFile,
  getArg,
  buildAnypointHeaders,
  apiBaseUrl,
} = require('./anypoint-common');
const { listZipEntries } = require('./example-sync');

loadEnvFile(path.join(__dirname, '..', '.env'));

const args = process.argv.slice(2);
const opts = {
  input: getArg(args, '--input', process.env.ANYPOINT_UPLOAD_INPUT || './oas-output'),
  zip: getArg(args, '--zip', process.env.ANYPOINT_ZIP_PATH || './oas-output.zip'),
  name: getArg(args, '--name', process.env.ANYPOINT_IMPORT_NAME || null),
  description: getArg(args, '--description', process.env.ANYPOINT_IMPORT_DESCRIPTION || 'OAS converted from RAML'),
  type: getArg(args, '--type', process.env.ANYPOINT_IMPORT_TYPE || 'oas'),
  region: getArg(args, '--region', process.env.ANYPOINT_REGION || 'eu1'),
  token: getArg(args, '--token', process.env.ANYPOINT_TOKEN),
  ownerId: getArg(args, '--owner-id', process.env.ANYPOINT_OWNER_ID),
  organizationId: getArg(args, '--organization-id', process.env.ANYPOINT_ORGANIZATION_ID),
  skipZip: args.includes('--skip-zip'),
};

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function createZip(inputDir, zipPath) {
  const absInput = path.resolve(inputDir);
  const absZip = path.resolve(zipPath);

  if (!fs.existsSync(absInput)) {
    throw new Error(`Directório de input não encontrado: ${absInput}`);
  }

  ensureDir(path.dirname(absZip));
  if (fs.existsSync(absZip)) fs.unlinkSync(absZip);

  const entries = listZipEntries(absInput);
  if (entries.length === 0) {
    throw new Error(`Directório de input vazio: ${absInput}`);
  }

  // Conteúdo de oas-output na raiz do ZIP (sem pasta oas-output/)
  execFileSync('zip', ['-r', absZip, ...entries], {
    cwd: absInput,
    stdio: 'inherit',
  });

  return absZip;
}

async function uploadProject(zipPath) {
  const url = `${apiBaseUrl(opts.region)}/projects/import`;
  const headers = buildAnypointHeaders({
    token: opts.token,
    ownerId: opts.ownerId,
    organizationId: opts.organizationId,
    accept: null,
  });

  const fileBuffer = fs.readFileSync(zipPath);
  const form = new FormData();
  form.append('file', new Blob([fileBuffer], { type: 'application/zip' }), path.basename(zipPath));
  form.append('description', opts.description);
  form.append('name', opts.name);
  form.append('type', opts.type);

  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: form,
  });

  const bodyText = await response.text();
  let bodyJson = null;
  try {
    bodyJson = bodyText ? JSON.parse(bodyText) : null;
  } catch {
    bodyJson = null;
  }

  if (!response.ok) {
    throw new Error(
      `${response.status} ${response.statusText} — ${url}` +
      (bodyText ? `\n${bodyText.slice(0, 500)}` : '')
    );
  }

  return { status: response.status, body: bodyJson || bodyText };
}

async function main() {
  if (!opts.name) {
    console.error('\n❌  --name é obrigatório (ou ANYPOINT_IMPORT_NAME no .env).\n');
    process.exit(1);
  }

  console.log('\n══════════════════════════════════════════');
  console.log('  Anypoint Design Center — Upload');
  console.log('══════════════════════════════════════════\n');
  console.log(`📁 Input       : ${path.resolve(opts.input)}`);
  console.log(`🗜️  ZIP         : ${path.resolve(opts.zip)}`);
  console.log(`📦 Nome        : ${opts.name}`);
  console.log(`📝 Descrição   : ${opts.description}`);
  console.log(`🏷️  Tipo        : ${opts.type}`);
  console.log('');

  let zipPath = path.resolve(opts.zip);

  if (opts.skipZip) {
    if (!fs.existsSync(zipPath)) {
      throw new Error(`ZIP não encontrado: ${zipPath}`);
    }
    console.log('⏭️  A usar ZIP existente (sem recomprimir)\n');
  } else {
    console.log('🗜️  A comprimir output...\n');
    zipPath = createZip(opts.input, opts.zip);
    const sizeKb = Math.round(fs.statSync(zipPath).size / 1024);
    console.log(`\n✅ ZIP criado (${sizeKb} KB): ${zipPath}\n`);
  }

  console.log('⬆️  A importar projecto no Design Center...\n');
  const result = await uploadProject(zipPath);

  const reportPath = path.join(path.dirname(zipPath), 'anypoint-upload-report.json');
  fs.writeFileSync(reportPath, JSON.stringify({
    timestamp: new Date().toISOString(),
    input: path.resolve(opts.input),
    zip: zipPath,
    name: opts.name,
    description: opts.description,
    type: opts.type,
    response: result.body,
  }, null, 2));

  console.log('✅ Import concluído');
  if (result.body && typeof result.body === 'object') {
    if (result.body.id) console.log(`   › Project ID: ${result.body.id}`);
    if (result.body.name) console.log(`   › Nome: ${result.body.name}`);
  }
  console.log(`\n📋 Relatório: ${reportPath}`);
  console.log('══════════════════════════════════════════\n');
}

main().catch(err => {
  console.error('\n💥 Erro inesperado:', err.message);
  process.exit(1);
});
