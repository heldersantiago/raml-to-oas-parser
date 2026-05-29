'use strict';

const fs = require('fs');

function loadEnvFile(envPath) {
  if (!fs.existsSync(envPath)) return;

  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;

    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    if (!(key in process.env) || process.env[key] === '') {
      process.env[key] = value;
    }
  }
}

function getArg(args, flag, def) {
  const i = args.indexOf(flag);
  return i !== -1 && args[i + 1] ? args[i + 1] : def;
}

function buildAnypointHeaders({ token, ownerId, organizationId, accept = 'application/json' }) {
  if (!token) {
    throw new Error('Token em falta. Definir --token ou ANYPOINT_TOKEN.');
  }
  if (!ownerId) {
    throw new Error('Owner ID em falta. Definir --owner-id ou ANYPOINT_OWNER_ID.');
  }
  if (!organizationId) {
    throw new Error('Organization ID em falta. Definir --organization-id ou ANYPOINT_ORGANIZATION_ID.');
  }

  const headers = {
    Authorization: `Bearer ${token}`,
    'x-owner-id': ownerId,
    'x-organization-id': organizationId,
  };

  if (accept) headers.Accept = accept;
  return headers;
}

function apiBaseUrl(region) {
  return `https://${region}.anypoint.mulesoft.com/designcenter/api-designer`;
}

module.exports = {
  loadEnvFile,
  getArg,
  buildAnypointHeaders,
  apiBaseUrl,
};
