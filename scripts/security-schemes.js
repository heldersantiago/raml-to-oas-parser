'use strict';

const fs = require('fs');
const path = require('path');

/**
 * webapi-parser copies securedBy into operation.security but often omits
 * components.securitySchemes. AMF output also uses RAML 2.0-style oauth flows.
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
    if (spec.components.securitySchemes[name]) {
      spec.components.securitySchemes[name] = normalizeOas3SecurityScheme(
        spec.components.securitySchemes[name]
      );
      continue;
    }

    const ramlFile = librarySchemeFiles[name];
    if (ramlFile && fs.existsSync(ramlFile)) {
      spec.components.securitySchemes[name] = ramlSecuritySchemeToOas3(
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

  for (const [, libRef] of Object.entries(uses)) {
    const libPath = path.join(apiDir, libRef.replace(/^\//, ''));
    if (!fs.existsSync(libPath)) continue;

    const libContent = fs.readFileSync(libPath, 'utf8');
    const libDir = path.dirname(libPath);
    Object.assign(schemeFiles, parseLibrarySecuritySchemes(libContent, libDir));
  }

  if (path.basename(sourceRamlPath) === 'library.raml') {
    Object.assign(
      schemeFiles,
      parseLibrarySecuritySchemes(mainContent, apiDir)
    );
  }

  return schemeFiles;
}

function loadSecuritySchemeRamlMap(sourceRamlPath, schemeComponentName) {
  if (!sourceRamlPath) return {};

  const dir = path.dirname(sourceRamlPath);
  const base = path.basename(sourceRamlPath, '.raml');

  if (dir.endsWith(`${path.sep}securitySchemes`) || dir.includes(`${path.sep}securitySchemes${path.sep}`)) {
    return { [schemeComponentName || toSchemeKey(base)]: sourceRamlPath };
  }

  if (path.basename(sourceRamlPath) === 'library.raml') {
    return parseLibrarySecuritySchemes(fs.readFileSync(sourceRamlPath, 'utf8'), dir);
  }

  return {};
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

function ramlSecuritySchemeToOas3(ramlContent) {
  if (isOAuthRaml(ramlContent)) return ramlOAuth2ToOas3(ramlContent);
  return ramlApiKeyToOas3(ramlContent);
}

function isOAuthRaml(content) {
  return /type:\s*OAuth\s*2\.0/i.test(content) || /type:\s*oauth2/i.test(content);
}

function ramlOAuth2ToOas3(ramlContent) {
  const description = readBlockScalar(ramlContent, 'description');
  const tokenUrl = readSettingsScalar(ramlContent, 'accessTokenUri');
  const authorizationUrl = readSettingsScalar(ramlContent, 'authorizationUri');
  const grants = parseAuthorizationGrants(ramlContent);
  const scopes = parseScopesList(ramlContent);

  const flows = {};

  if (grants.includes('client_credentials') || (!grants.length && tokenUrl)) {
    flows.clientCredentials = { tokenUrl, scopes };
  }
  if (grants.includes('authorization_code') || grants.includes('authorizationCode')) {
    flows.authorizationCode = { tokenUrl, authorizationUrl, scopes };
  }
  if (grants.includes('password')) {
    flows.password = { tokenUrl, scopes };
  }
  if (grants.includes('implicit')) {
    flows.implicit = { authorizationUrl, scopes };
  }

  if (Object.keys(flows).length === 0 && tokenUrl) {
    flows.clientCredentials = { tokenUrl, scopes };
  }

  return {
    type: 'oauth2',
    description: description || 'OAuth 2.0',
    flows,
  };
}

function ramlApiKeyToOas3(ramlContent) {
  const description = readBlockScalar(ramlContent, 'description');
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
      ? `Required headers: ${headerNames.join(', ')}.`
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

/** Corrige output AMF/Swagger2 do webapi-parser para OAS 3.0. */
function normalizeOas3SecurityScheme(def) {
  if (!def || typeof def !== 'object') return def;

  if (def.type === 'x-client-id' || def.type === 'x-Client-Id') {
    return amfClientIdToApiKey(def);
  }

  if (def.type === 'oauth2') {
    return amfOAuth2ToOas3(def);
  }

  if (def.type === 'basic') {
    return { type: 'http', scheme: 'basic', description: def.description };
  }

  if (def.flow && !def.flows) {
    return convertSecurityScheme(def);
  }

  return stripAmfSecurityExtensions(def);
}

function amfOAuth2ToOas3(def) {
  const description = mergeDescribedByIntoDescription(def);
  const flows = normalizeOauthFlows(def.flows || {});

  return stripAmfSecurityExtensions({
    type: 'oauth2',
    description,
    flows,
  });
}

function amfClientIdToApiKey(def) {
  const headers = def['x-amf-describedBy']?.headers || {};
  const names = Object.keys(headers);
  const description = mergeDescribedByIntoDescription(def);

  if (names.length === 0) {
    return stripAmfSecurityExtensions({
      type: 'apiKey',
      in: 'header',
      name: 'AppID',
      description: description || 'Client credentials',
    });
  }

  const extra = names.slice(1);
  const fullDescription = [
    description,
    extra.length ? `Required headers: ${names.join(', ')}.` : null,
  ]
    .filter(Boolean)
    .join(' ');

  return stripAmfSecurityExtensions({
    type: 'apiKey',
    in: 'header',
    name: names[0],
    description: fullDescription || headers[names[0]]?.description,
  });
}

function normalizeOauthFlows(flows) {
  const normalized = {};

  for (const [rawName, flowDef] of Object.entries(flows || {})) {
    if (!flowDef || typeof flowDef !== 'object') continue;

    const flowKey = mapOauthFlowName(rawName);
    normalized[flowKey] = {
      ...(flowDef.authorizationUrl ? { authorizationUrl: flowDef.authorizationUrl } : {}),
      ...(flowDef.tokenUrl ? { tokenUrl: flowDef.tokenUrl } : {}),
      ...(flowDef.refreshUrl ? { refreshUrl: flowDef.refreshUrl } : {}),
      scopes: normalizeOauthScopes(flowDef.scopes),
    };
  }

  return normalized;
}

function mapOauthFlowName(name) {
  const key = String(name ?? '').toLowerCase();
  const map = {
    null: 'clientCredentials',
    client_credentials: 'clientCredentials',
    clientcredentials: 'clientCredentials',
    application: 'clientCredentials',
    password: 'password',
    implicit: 'implicit',
    authorizationcode: 'authorizationCode',
    authorization_code: 'authorizationCode',
    accesscode: 'authorizationCode',
  };
  return map[key] || name;
}

function normalizeOauthScopes(scopes) {
  if (!scopes || typeof scopes !== 'object') return {};
  const out = {};
  for (const [scope, desc] of Object.entries(scopes)) {
    if (desc === null || desc === undefined || desc === 'null') {
      out[scope] = '';
    } else {
      out[scope] = String(desc);
    }
  }
  return out;
}

function mergeDescribedByIntoDescription(def) {
  const parts = [def.description].filter(Boolean);
  const describedBy = def['x-amf-describedBy'];
  if (describedBy?.headers?.Authorization) {
    parts.push('Send OAuth 2 access token in Authorization header.');
  }
  return parts.join(' ').trim() || undefined;
}

function stripAmfSecurityExtensions(def) {
  const clean = { ...def };
  delete clean['x-amf-fragmentType'];
  delete clean['x-amf-describedBy'];
  delete clean['x-amf-usage'];
  delete clean.flow;
  delete clean.authorizationUrl;
  delete clean.tokenUrl;
  delete clean.scopes;
  return clean;
}

function convertSecurityScheme(def) {
  const scheme = { ...def };
  const swType = scheme.type;

  if (swType === 'oauth2' && scheme.flow) {
    const flowKey = mapOauthFlowName(scheme.flow === 'accessCode' ? 'authorizationCode' : scheme.flow);
    scheme.flows = {
      [flowKey]: {
        authorizationUrl: scheme.authorizationUrl,
        tokenUrl: scheme.tokenUrl,
        scopes: normalizeOauthScopes(scheme.scopes),
      },
    };
    delete scheme.flow;
    delete scheme.authorizationUrl;
    delete scheme.tokenUrl;
    delete scheme.scopes;
  }

  if (swType === 'basic') {
    scheme.type = 'http';
    scheme.scheme = 'basic';
  }

  return stripAmfSecurityExtensions(scheme);
}

function normalizeDocumentSecuritySchemes(doc, options = {}) {
  hoistRootSecuritySchemes(doc);

  const bucket = doc.components?.securitySchemes;
  if (!bucket || typeof bucket !== 'object') return 0;

  const ramlFiles = loadSecuritySchemeRamlMap(
    options.sourceRamlPath,
    options.schemeComponentName
  );

  let count = 0;
  for (const name of Object.keys(bucket)) {
    const ramlPath = ramlFiles[name];
    if (ramlPath && fs.existsSync(ramlPath)) {
      bucket[name] = ramlSecuritySchemeToOas3(fs.readFileSync(ramlPath, 'utf8'));
    } else {
      bucket[name] = normalizeOas3SecurityScheme(bucket[name]);
    }
    count++;
  }

  return count;
}

function hoistRootSecuritySchemes(doc) {
  doc.components = doc.components || {};
  doc.components.securitySchemes = doc.components.securitySchemes || {};

  if (doc.securitySchemes && typeof doc.securitySchemes === 'object') {
    Object.assign(doc.components.securitySchemes, doc.securitySchemes);
    delete doc.securitySchemes;
  }

  if (doc['x-amf-securitySchemes'] && typeof doc['x-amf-securitySchemes'] === 'object') {
    for (const [name, def] of Object.entries(doc['x-amf-securitySchemes'])) {
      if (!doc.components.securitySchemes[name]) {
        doc.components.securitySchemes[name] = normalizeOas3SecurityScheme(def);
      }
    }
    delete doc['x-amf-securitySchemes'];
  }
}

function wrapSecuritySchemeFragment(doc, options) {
  const schemeName = options.schemeComponentName || toSchemeKey(options.schemaName || 'SecurityScheme');
  let scheme;

  if (options.sourceRamlPath && fs.existsSync(options.sourceRamlPath)) {
    scheme = ramlSecuritySchemeToOas3(fs.readFileSync(options.sourceRamlPath, 'utf8'));
  } else {
    scheme = normalizeOas3SecurityScheme(doc);
  }

  for (const key of Object.keys(doc)) delete doc[key];

  doc.openapi = options.openapiVersion || '3.0.3';
  doc.info = {
    title: options.title || schemeName,
    version: '1.0.0',
  };
  doc.components = {
    securitySchemes: {
      [schemeName]: scheme,
    },
  };

  return schemeName;
}

function isSecuritySchemeFragment(doc) {
  const fragmentType = String(doc['x-amf-fragmentType'] || '');
  return (
    fragmentType.includes('SecurityScheme') ||
    doc.type === 'oauth2' ||
    doc.type === 'x-client-id'
  );
}

function parseAuthorizationGrants(content) {
  const match = content.match(/authorizationGrants:\s*\[([^\]]+)\]/i);
  if (!match) return [];
  return match[1]
    .split(',')
    .map(s => s.trim().replace(/['"]/g, ''))
    .filter(Boolean);
}

function parseScopesList(content) {
  const scopes = {};
  const lines = content.split('\n');
  let inScopes = false;

  for (const line of lines) {
    if (/^\s+scopes:\s*$/.test(line)) {
      inScopes = true;
      continue;
    }
    if (!inScopes) continue;
    if (/^\s{4}\w/.test(line) && !/^\s{6}-/.test(line)) break;

    const item = line.match(/^\s{4,8}-\s+(.+)$/);
    if (item) {
      const scope = item[1].trim();
      scopes[scope] = '';
    }
  }

  return scopes;
}

function readSettingsScalar(content, key) {
  const match = content.match(new RegExp(`^\\s{2}${key}:\\s*(.+)`, 'm'));
  return match ? match[1].trim() : undefined;
}

function readBlockScalar(content, key) {
  const lines = content.split('\n');
  let capturing = false;
  const block = [];

  for (const line of lines) {
    if (new RegExp(`^\\s*${key}:\\s*\\|`).test(line)) {
      capturing = true;
      continue;
    }
    if (capturing) {
      if (/^\S/.test(line)) break;
      if (/^\s{2}\w+:/.test(line) && !/^\s{4,}/.test(line)) break;
      block.push(line.replace(/^\s{4}/, ''));
    }
  }

  return block.join('\n').trim();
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

function toSchemeKey(name) {
  if (!name) return 'SecurityScheme';
  return name[0].toLowerCase() + name.slice(1).replace(/[^a-zA-Z0-9]+(.)/g, (_, c) => c.toUpperCase());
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
  'oauth-scheme': {
    type: 'oauth2',
    description: 'OAuth 2.0 for authenticating all API requests.',
    flows: {
      clientCredentials: {
        tokenUrl:
          'https://login.microsoftonline.com/cb21c518-f298-4d3b-8d6e-6114d4ec6930/oauth2/v2.0/token',
        scopes: {},
      },
    },
  },
};

module.exports = {
  resolveSecuritySchemes,
  collectUsedSecuritySchemeNames,
  ramlSecuritySchemeToOas3,
  normalizeOas3SecurityScheme,
  normalizeDocumentSecuritySchemes,
  wrapSecuritySchemeFragment,
  isSecuritySchemeFragment,
  loadSecuritySchemeRamlMap,
  // legacy alias
  ramlSecuritySchemeToOas: ramlApiKeyToOas3,
};
