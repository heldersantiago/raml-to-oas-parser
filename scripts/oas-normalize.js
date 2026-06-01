#!/usr/bin/env node
/**
 * oas-normalize.js — Garante que o output do conversor é OpenAPI 3.0 (sem Swagger 2.0 / RAML body).
 */

'use strict';

const path = require('path');
const {
  normalizeDocumentSecuritySchemes,
  wrapSecuritySchemeFragment,
  isSecuritySchemeFragment,
} = require('./security-schemes');

const OAS_VERSION = '3.0.3';
/** AMF emite "2.0" = versão do fragmento RAML no vocabulário MuleSoft, não OpenAPI. */
const AMF_FRAGMENT_OAS_VERSION = '3.0';

function normalizeToOas3(doc, options = {}) {
  const stats = {
    swaggerRemoved: 0,
    bodyToContent: 0,
    schemasHoisted: 0,
    fragmentsWrapped: 0,
    securitySchemesNormalized: 0,
    amfFragmentTypeUpgraded: 0,
    emptyComponentsRemoved: 0,
  };

  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { doc: null, stats, skipped: 'not-an-object' };
  }

  if (isRdfJsonLd(doc)) {
    return { doc: null, stats, skipped: 'rdf-json-ld' };
  }

  if (doc.swagger === '2.0' || doc.swagger === 2) {
    migrateSwagger2Library(doc, stats);
  }

  convertBodyToContent(doc, stats);
  hoistTopLevelSchemas(doc, stats);
  migrateSecurityDefinitions(doc, stats);
  stats.securitySchemesNormalized += normalizeDocumentSecuritySchemes(doc, options);

  if (doc['x-amf-fragmentType']) {
    wrapFragmentAsOas3(doc, options, stats);
  }

  if (hasApiPaths(doc)) {
    ensureOpenApiVersion(doc);
    delete doc.swagger;
  } else if (!doc.openapi) {
    ensureOpenApiVersion(doc);
    if (!doc.info) {
      doc.info = {
        title: options.title || 'RAML fragment',
        version: '1.0.0',
      };
    }
  }

  cleanEmptyComponents(doc, stats);
  stripSwagger2Keys(doc, stats);
  upgradeAmfMetadataToOas3(doc, stats);

  return { doc, stats, skipped: null };
}

function isRdfJsonLd(doc) {
  return Boolean(doc['@id'] || doc['@type'] || doc['@value']);
}

function hasApiPaths(doc) {
  return Boolean(doc.paths && typeof doc.paths === 'object' && Object.keys(doc.paths).length > 0);
}

function ensureOpenApiVersion(doc) {
  if (!doc.openapi || !String(doc.openapi).startsWith('3.')) {
    doc.openapi = OAS_VERSION;
  }
}

function migrateSwagger2Library(doc, stats) {
  doc.components = doc.components || {};

  if (doc.schemas && typeof doc.schemas === 'object') {
    doc.components.schemas = { ...doc.components.schemas, ...doc.schemas };
    delete doc.schemas;
    stats.schemasHoisted++;
  }

  if (doc.definitions && typeof doc.definitions === 'object') {
    doc.components.schemas = { ...doc.components.schemas, ...doc.definitions };
    delete doc.definitions;
    stats.schemasHoisted++;
  }

  migrateSecurityDefinitions(doc, stats);

  delete doc.swagger;
  delete doc.basePath;
  delete doc.consumes;
  delete doc.produces;
  stats.swaggerRemoved++;

  ensureOpenApiVersion(doc);
  if (!doc.info) {
    doc.info = { title: 'RAML library', version: '1.0.0' };
  }
}

function migrateSecurityDefinitions(doc, stats) {
  if (!doc.securityDefinitions || typeof doc.securityDefinitions !== 'object') return;

  doc.components = doc.components || {};
  doc.components.securitySchemes = doc.components.securitySchemes || {};

  for (const [name, def] of Object.entries(doc.securityDefinitions)) {
    doc.components.securitySchemes[name] = convertSecurityScheme(def);
  }

  delete doc.securityDefinitions;
  stats.securitySchemesMigrated = (stats.securitySchemesMigrated || 0) + 1;
}

function convertSecurityScheme(def) {
  if (!def || typeof def !== 'object') return def;

  const scheme = { ...def };
  const swType = scheme.type;

  if (swType === 'oauth2' && scheme.flow) {
    const flow = scheme.flow;
    const flowKey = flow === 'accessCode' ? 'authorizationCode' : flow;
    scheme.flows = {
      [flowKey]: {
        authorizationUrl: scheme.authorizationUrl,
        tokenUrl: scheme.tokenUrl,
        scopes: scheme.scopes || {},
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
  if (swType === 'apiKey') {
    scheme.type = 'apiKey';
    scheme.in = scheme.in || 'header';
    scheme.name = scheme.name || 'Authorization';
  }

  return scheme;
}

function hoistTopLevelSchemas(doc, stats) {
  if (!doc.schemas || typeof doc.schemas !== 'object') return;
  doc.components = doc.components || {};
  doc.components.schemas = { ...doc.components.schemas, ...doc.schemas };
  delete doc.schemas;
  stats.schemasHoisted++;
}

function wrapFragmentAsOas3(doc, options, stats) {
  const fragmentType = String(doc['x-amf-fragmentType'] || '');

  if (isSecuritySchemeFragment(doc)) {
    wrapSecuritySchemeFragment(doc, {
      ...options,
      openapiVersion: OAS_VERSION,
      schemeComponentName: options.schemeComponentName
        || (options.sourceRamlPath ? path.basename(options.sourceRamlPath, '.raml') : options.schemaName),
    });
    stats.securitySchemesNormalized++;
    stats.fragmentsWrapped++;
    return;
  }

  if (fragmentType.includes('DataType') && doc.type) {
    doc.components = doc.components || {};
    doc.components.schemas = doc.components.schemas || {};
    const name = options.schemaName || 'Fragment';
    if (!doc.components.schemas[name]) {
      doc.components.schemas[name] = extractJsonSchema(doc);
    }
    delete doc.type;
    delete doc.properties;
    delete doc.required;
    delete doc.additionalProperties;
    delete doc.items;
    delete doc.description;
    stats.fragmentsWrapped++;
  }

  ensureOpenApiVersion(doc);
  if (!doc.info) {
    doc.info = {
      title: options.title || 'RAML fragment',
      version: '1.0.0',
    };
  }
  stats.fragmentsWrapped++;
}

function extractJsonSchema(doc) {
  const keys = ['type', 'properties', 'required', 'additionalProperties', 'items', 'description', 'enum', 'format', 'example', 'examples'];
  const schema = {};
  for (const key of keys) {
    if (doc[key] !== undefined) schema[key] = doc[key];
  }
  return schema;
}

function convertBodyToContent(root, stats) {
  walk(root, (value, parent, key) => {
    if (key !== 'body' || !parent || !value || typeof value !== 'object' || Array.isArray(value)) {
      return;
    }
    if (parent.content) return;

    parent.content = {};
    for (const [mediaType, mediaValue] of Object.entries(value)) {
      parent.content[mediaType] = normalizeMediaType(mediaValue);
    }
    delete parent.body;
    stats.bodyToContent++;
  });
}

function normalizeMediaType(media) {
  if (!media || typeof media !== 'object') return media;

  const out = { ...media };

  if (out.type !== undefined && out.schema === undefined) {
    if (typeof out.type === 'string') {
      out.schema = out.type.endsWith('.raml') || out.type.endsWith('.yaml') || out.type.endsWith('.json')
        ? { $ref: out.type }
        : { type: out.type };
    } else {
      out.schema = out.type;
    }
    delete out.type;
  }

  return out;
}

function upgradeFragmentTypeLabel(label) {
  if (typeof label !== 'string') return label;
  if (!/^2\.0\b/.test(label)) return label;
  return label.replace(/^2\.0\b/, AMF_FRAGMENT_OAS_VERSION);
}

function upgradeAmfMetadataToOas3(root, stats) {
  walk(root, (value, parent, key) => {
    if (key !== 'x-amf-fragmentType' || typeof value !== 'string') return;
    const upgraded = upgradeFragmentTypeLabel(value);
    if (upgraded === value) return;
    parent[key] = upgraded;
    stats.amfFragmentTypeUpgraded = (stats.amfFragmentTypeUpgraded || 0) + 1;
  });

  if (root.openapi && String(root.openapi).startsWith('3.') && root['x-amf-fragmentType']) {
    root['x-oas-target-version'] = OAS_VERSION;
  }
}

function finalizeOas3Document(doc) {
  const stats = { emptyComponentsRemoved: 0, amfFragmentTypeUpgraded: 0 };
  cleanEmptyComponents(doc, stats);
  stripSwagger2Keys(doc, stats);
  upgradeAmfMetadataToOas3(doc, stats);
  return stats;
}

function cleanEmptyComponents(doc, stats) {
  if (!doc.components || typeof doc.components !== 'object') return;

  for (const [section, bucket] of Object.entries(doc.components)) {
    if (bucket && typeof bucket === 'object' && Object.keys(bucket).length === 0) {
      delete doc.components[section];
      stats.emptyComponentsRemoved++;
    }
  }

  if (doc.components && Object.keys(doc.components).length === 0) {
    delete doc.components;
    stats.emptyComponentsRemoved++;
  }
}

function stripSwagger2Keys(doc, stats) {
  const swaggerOnly = ['swagger', 'definitions', 'basePath', 'consumes', 'produces', 'securityDefinitions'];
  for (const key of swaggerOnly) {
    if (key in doc) {
      delete doc[key];
      if (key === 'swagger') stats.swaggerRemoved++;
    }
  }
}

function validateOas3Document(doc) {
  const issues = [];

  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    issues.push('not-a-valid-object');
    return issues;
  }

  if (doc.swagger) issues.push('contains-swagger-2.0');
  if (doc.definitions) issues.push('contains-swagger-definitions');
  if (doc.schemas && !doc.components) issues.push('contains-top-level-schemas');

  if (hasSwagger2Body(doc)) issues.push('contains-raml-body-key');

  if (hasApiPaths(doc) && !String(doc.openapi || '').startsWith('3.')) {
    issues.push('api-missing-openapi-3');
  }

  if (hasAmfFragmentType20(doc)) {
    issues.push('contains-amf-fragment-type-2.0');
  }

  return issues;
}

function hasAmfFragmentType20(obj, seen = new Set()) {
  if (!obj || typeof obj !== 'object') return false;
  if (seen.has(obj)) return false;
  seen.add(obj);

  if (typeof obj['x-amf-fragmentType'] === 'string' && /^2\.0\b/.test(obj['x-amf-fragmentType'])) {
    return true;
  }

  if (Array.isArray(obj)) {
    return obj.some(item => hasAmfFragmentType20(item, seen));
  }

  return Object.values(obj).some(v => hasAmfFragmentType20(v, seen));
}

function hasSwagger2Body(obj, seen = new Set()) {
  if (!obj || typeof obj !== 'object') return false;
  if (seen.has(obj)) return false;
  seen.add(obj);

  if (Object.prototype.hasOwnProperty.call(obj, 'body') && obj.content === undefined) {
    const body = obj.body;
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      const keys = Object.keys(body);
      if (keys.some(k => k.includes('/'))) return true;
    }
  }

  if (Array.isArray(obj)) {
    return obj.some(item => hasSwagger2Body(item, seen));
  }

  return Object.values(obj).some(v => hasSwagger2Body(v, seen));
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

function fragmentTitleFromPath(filePath) {
  return path.basename(filePath, '.raml')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .replace(/\b\w/g, c => c.toUpperCase())
    .trim() || 'RAML fragment';
}

function schemaNameFromPath(filePath) {
  const base = path.basename(filePath, '.raml');
  const clean = base
    .replace(/[^a-zA-Z0-9]+(.)/g, (_, c) => c.toUpperCase())
    .replace(/^(.)/, c => c.toUpperCase());
  return clean || 'Fragment';
}

module.exports = {
  OAS_VERSION,
  AMF_FRAGMENT_OAS_VERSION,
  normalizeToOas3,
  finalizeOas3Document,
  upgradeAmfMetadataToOas3,
  upgradeFragmentTypeLabel,
  validateOas3Document,
  isRdfJsonLd,
  fragmentTitleFromPath,
  schemaNameFromPath,
};
