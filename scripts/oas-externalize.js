#!/usr/bin/env node
/**
 * oas-externalize.js — Extrai components OAS para ficheiros externos e partilha entre APIs.
 *
 * Estrutura gerada por API:
 *   oas-output/<api-name>/
 *     openapi.yaml
 *     components/
 *       schemas/*.yaml
 *       parameters/*.yaml
 *       responses/*.yaml
 *       ...
 *
 * Componentes idênticos entre APIs:
 *   oas-output/_shared/components/<section>/<name>.yaml
 *   oas-output/_shared/registry.json
 */

'use strict';

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

const COMPONENT_SECTIONS = [
  'schemas',
  'parameters',
  'requestBodies',
  'responses',
  'headers',
  'securitySchemes',
];

const INLINE_RENAMES = {
  InlineSchema1: 'ReadinessProbeResponse',
  InlineSchema6: 'CommonErrorResponse',
  InlineSchema3: 'CorrelationIdHeader',
  InlineSchema4: 'RqUIDHeader',
  InlineSchema5: 'UserInvokeHeader',
  InlineSchema2: 'AuthorizationHeader',
  InlineSchema7: 'CorrelationIdResponseHeader',
  InlineRequestBody1: null, // removed when empty on GET
};

const MIN_INLINE_SCHEMA_CHARS = 400;

function externalizeSpec(spec, options) {
  const {
    apiName,
    outputDir,
    format = 'yaml',
    minSchemaChars = MIN_INLINE_SCHEMA_CHARS,
  } = options;

  if (!spec.paths || typeof spec.paths !== 'object') {
    return { externalized: false, reason: 'no-paths' };
  }

  const apiRoot = path.join(outputDir, apiName);
  const sharedRoot = path.join(outputDir, '_shared');
  const registry = loadRegistry(sharedRoot);

  spec.components = spec.components || {};

  polishSpec(spec);
  extractLargeOperationResponseSchemas(spec, minSchemaChars);
  hoistDuplicateOperationResponses(spec);
  renameInlineComponents(spec);

  const stats = {
    apiRoot,
    filesWritten: 0,
    sharedRefs: 0,
    schemasExtracted: 0,
  };

  ensureDir(apiRoot);
  ensureDir(path.join(sharedRoot, 'components'));

  const { pathMap, assignments } = planComponentFiles(spec.components, apiRoot, sharedRoot, registry, stats);
  writeComponentFiles(assignments, spec.components, apiRoot, sharedRoot, pathMap, stats);

  for (const section of COMPONENT_SECTIONS) {
    const bucket = spec.components[section];
    if (!bucket) continue;

    for (const name of Object.keys({ ...bucket })) {
      const definition = bucket[name];
      if (!definition || typeof definition !== 'object') continue;
      if (definition.$ref && !String(definition.$ref).startsWith('#/components/')) {
        continue;
      }

      const relRef = pathMap[`#/components/${section}/${name}`];
      if (!relRef) continue;

      bucket[name] = { $ref: relRef };
    }
  }

  const mainFile = path.join(apiRoot, format === 'json' ? 'openapi.json' : 'openapi.yaml');
  writeDocument(mainFile, spec, format);
  saveRegistry(sharedRoot, registry);

  return { externalized: true, mainFile, ...stats };
}

function polishSpec(spec) {
  delete spec.schemes;

  const removedBodies = new Set();

  if (spec.components?.requestBodies) {
    for (const [name, body] of Object.entries(spec.components.requestBodies)) {
      if (isEmptyRequestBody(body)) {
        removedBodies.add(name);
        delete spec.components.requestBodies[name];
      }
    }
    if (Object.keys(spec.components.requestBodies).length === 0) {
      delete spec.components.requestBodies;
    }
  }

  forEachOperation(spec, (_opPath, method, op, pathItem) => {
    if (isEmptyRequestBody(op.requestBody) || refsRemovedBody(op.requestBody, removedBodies)) {
      delete op.requestBody;
    }
    if (pathItem && isEmptyRequestBody(pathItem.requestBody)) {
      delete pathItem.requestBody;
    }
  });

  walk(spec, (value, parent, key) => {
    if (key === 'requestBody' && refsRemovedBody(value, removedBodies)) {
      delete parent[key];
    }
  });
}

function refsRemovedBody(body, removedBodies) {
  if (!body?.$ref || removedBodies.size === 0) return false;
  const match = body.$ref.match(/^#\/components\/requestBodies\/(.+)$/);
  return Boolean(match && removedBodies.has(match[1]));
}

function extractLargeOperationResponseSchemas(spec, minChars) {
  spec.components.schemas = spec.components.schemas || {};
  const existing = new Set(Object.keys(spec.components.schemas));
  let index = 1;

  forEachOperation(spec, (opPath, method, op) => {
    const success = op.responses?.['200'];
    if (!success || success.$ref) return;

    const schema = success.content?.['application/json']?.schema;
    if (!schema || schema.$ref || !isInlineObject(schema)) return;
    if (JSON.stringify(schema).length < minChars) return;

    const baseName = op.operationId
      ? sanitizeName(op.operationId)
      : sanitizeName(`${method}-${opPath}`);
    const compName = uniqueName(`${baseName}Response`, existing);
    existing.add(compName);

    spec.components.schemas[compName] = deepClone(schema);
    success.content['application/json'].schema = {
      $ref: `#/components/schemas/${compName}`,
    };
  });
}

function hoistDuplicateOperationResponses(spec) {
  const methods = ['get', 'post', 'put', 'patch', 'delete'];
  const errorStatuses = ['203', '400', '401', '404', '405', '406', '412', '415', '500', '501', '502', '503', '504'];

  for (const pathItem of Object.values(spec.paths || {})) {
    const signatures = [];

    for (const method of methods) {
      const op = pathItem[method];
      if (!op?.responses) continue;

      const errorBlock = {};
      let hasErrors = false;
      for (const status of errorStatuses) {
        if (op.responses[status]) {
          errorBlock[status] = op.responses[status];
          hasErrors = true;
        }
      }
      if (!hasErrors) continue;

      signatures.push({ method, op, fp: fingerprint(errorBlock), errorBlock });
    }

    if (signatures.length < 2) continue;

    const groups = new Map();
    for (const entry of signatures) {
      if (!groups.has(entry.fp)) groups.set(entry.fp, []);
      groups.get(entry.fp).push(entry);
    }

    for (const group of groups.values()) {
      if (group.length < 2) continue;
      // Same error set on multiple methods — left as-is (already $ref to shared components)
    }
  }
}

function renameInlineComponents(spec) {
  if (!spec.components) return;
  const refUpdates = [];

  for (const section of COMPONENT_SECTIONS) {
    const bucket = spec.components[section];
    if (!bucket) continue;

    for (const [oldName, newName] of Object.entries(INLINE_RENAMES)) {
      if (newName === null) continue;
      if (!bucket[oldName]) continue;
      if (bucket[newName]) continue;

      bucket[newName] = bucket[oldName];
      delete bucket[oldName];
      refUpdates.push({
        oldRef: `#/components/${section}/${oldName}`,
        newRef: `#/components/${section}/${newName}`,
      });
    }
  }

  const responses = spec.components.responses;
  if (responses) {
    const statusDescriptions = {
      InlineResponse2: 'ErrorNonAuthoritativeInformation',
      InlineResponse3: 'ErrorBadRequest',
      InlineResponse4: 'ErrorUnauthorized',
      InlineResponse5: 'ErrorNotFound',
      InlineResponse6: 'ErrorMethodNotAllowed',
      InlineResponse7: 'ErrorNotAcceptable',
      InlineResponse8: 'ErrorPreconditionFailed',
      InlineResponse9: 'ErrorUnsupportedMediaType',
      InlineResponse10: 'ErrorInternalServerError',
      InlineResponse11: 'ErrorNotImplemented',
      InlineResponse12: 'ErrorBadGateway',
      InlineResponse13: 'ErrorServiceUnavailable',
    };

    for (const [oldName, newName] of Object.entries(statusDescriptions)) {
      if (!responses[oldName] || responses[newName]) continue;
      responses[newName] = responses[oldName];
      delete responses[oldName];
      refUpdates.push({
        oldRef: `#/components/responses/${oldName}`,
        newRef: `#/components/responses/${newName}`,
      });
    }

    if (responses.InlineResponse1 && !responses.ReadinessProbeOk) {
      const probeLike = JSON.stringify(responses.InlineResponse1).toLowerCase();
      const isProbe = probeLike.includes('readiness') || probeLike.includes('liveness') || probeLike.includes('probe');
      const newName = isProbe ? 'ReadinessProbeOk' : 'ErrorUnauthorized';
      if (!responses[newName]) {
        responses[newName] = responses.InlineResponse1;
        delete responses.InlineResponse1;
        refUpdates.push({
          oldRef: '#/components/responses/InlineResponse1',
          newRef: `#/components/responses/${newName}`,
        });
      }
    }
  }

  applyRenameRefUpdates(spec, refUpdates);
}

function applyRenameRefUpdates(spec, renames) {
  for (const { oldRef, newRef } of renames) {
    rewriteInternalRefs(spec, oldRef, newRef);
  }
}

function rewriteInternalRefs(root, oldRef, newRef) {
  walk(root, (value, parent, key) => {
    if (key === '$ref' && value === oldRef) {
      parent[key] = newRef;
    }
  });
}

function planComponentFiles(components, apiRoot, sharedRoot, registry, stats) {
  const pathMap = {};
  const assignments = [];

  for (const section of COMPONENT_SECTIONS) {
    const bucket = components[section];
    if (!bucket) continue;

    for (const [name, definition] of Object.entries(bucket)) {
      if (!definition || typeof definition !== 'object') continue;
      if (definition.$ref && !String(definition.$ref).startsWith('#/components/')) continue;

      const item = { section, name, definition: deepClone(definition) };

      // Cross-component #/components/* refs must stay in openapi.yaml so tools resolve them from the root document.
      if (hasInternalComponentRef(item.definition)) continue;

      const fp = fingerprint(item.definition);
      const registryKey = `${item.section}::${fp}`;

      if (registry[registryKey]) {
        pathMap[`#/components/${section}/${name}`] = registry[registryKey].relPathFromApi;
        stats.sharedRefs++;
        continue;
      }

      const useShared = shouldPromoteToShared(item);
      const fileAbs = useShared
        ? path.join(sharedRoot, 'components', section, `${name}.yaml`)
        : path.join(apiRoot, 'components', section, `${name}.yaml`);

      let targetRel = toPosix(path.relative(apiRoot, fileAbs));
      if (!targetRel.startsWith('.')) targetRel = `./${targetRel}`;

      registry[registryKey] = {
        relPathFromApi: targetRel,
        file: toPosix(path.relative(path.dirname(sharedRoot), fileAbs)),
        name,
        section,
      };

      pathMap[`#/components/${section}/${name}`] = targetRel;
      assignments.push({ ...item, fileAbs, targetRel });
    }
  }

  return { pathMap, assignments };
}

function writeComponentFiles(assignments, components, apiRoot, sharedRoot, pathMap, stats) {
  for (const item of assignments) {
    ensureDir(path.dirname(item.fileAbs));
    const isShared = item.fileAbs.startsWith(path.normalize(sharedRoot) + path.sep);
    let body = deepClone(item.definition);

    if (!isShared) {
      const fromFile = toPosix(path.relative(apiRoot, item.fileAbs));
      const internalMap = buildInternalRefMap(apiRoot, fromFile, pathMap);
      body = rewriteRefsForFile(body, internalMap);
    }

    writeDocument(item.fileAbs, body, 'yaml');
    stats.filesWritten++;
  }
}

function hasInternalComponentRef(definition) {
  let found = false;
  walk(definition, (_value, parent, key) => {
    if (found) return;
    if (key === '$ref' && typeof parent[key] === 'string' && parent[key].startsWith('#/components/')) {
      found = true;
    }
  });
  return found;
}

function buildInternalRefMap(apiRoot, refBase, pathMap) {
  const map = {};
  for (const [canonical, target] of Object.entries(pathMap)) {
    map[canonical] = refRelativeResolved(apiRoot, refBase, target);
  }
  return map;
}

function rewriteRefsForFile(obj, internalMap) {
  walk(obj, (value, parent, key) => {
    if (key !== '$ref' || typeof value !== 'string') return;
    if (value.startsWith('#/components/')) {
      parent[key] = internalMap[value] || value;
    }
  });
  return obj;
}

function refRelativeResolved(apiRoot, refBase, toFile) {
  const fromDir = refBase === '.'
    ? apiRoot
    : path.dirname(path.resolve(apiRoot, refBase));
  const toAbs = path.resolve(apiRoot, toFile);
  let rel = toPosix(path.relative(fromDir, toAbs));
  if (!rel.startsWith('.')) rel = `./${rel}`;
  return rel;
}

function shouldPromoteToShared(item) {
  if (item.section === 'schemas' && item.name === 'CommonErrorResponse') return true;
  if (item.section === 'responses' && (item.name.startsWith('Error') || item.name === 'ReadinessProbeOk')) return true;
  if (item.section === 'parameters' && item.name.startsWith('Header')) return true;
  return false;
}

function loadRegistry(sharedRoot) {
  const file = path.join(sharedRoot, 'registry.json');
  if (!fs.existsSync(file)) return {};
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

function saveRegistry(sharedRoot, registry) {
  ensureDir(sharedRoot);
  fs.writeFileSync(
    path.join(sharedRoot, 'registry.json'),
    JSON.stringify(registry, null, 2),
    'utf8'
  );
}

function writeDocument(filePath, doc, format) {
  const content = format === 'json'
    ? JSON.stringify(doc, null, 2)
    : yaml.dump(doc, { noRefs: true, lineWidth: 120 });
  fs.writeFileSync(filePath, content, 'utf8');
}

function isEmptyRequestBody(body) {
  if (!body) return true;
  if (body.$ref) return false;
  const content = body.content;
  return !content || Object.keys(content).length === 0;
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
    return Object.fromEntries(Object.keys(obj).sort().map(k => [k, sortKeys(obj[k])]));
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
    .filter(Boolean)
    .map((w, i) => (i === 0 ? w[0].toLowerCase() + w.slice(1) : w[0].toUpperCase() + w.slice(1)))
    .join('');
  if (!clean) return '';
  return clean[0].toUpperCase() + clean.slice(1);
}

function uniqueName(base, existing) {
  const initial = base || 'Component';
  if (!existing.has(initial)) return initial;
  let i = 2;
  while (existing.has(`${initial}${i}`)) i++;
  return `${initial}${i}`;
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

module.exports = {
  externalizeSpec,
  COMPONENT_SECTIONS,
};

if (require.main === module) {
  const args = process.argv.slice(2);
  const input = getArg('--file', null);
  const outputDir = getArg('--output', './oas-output');
  const apiName = getArg('--name', input ? path.basename(input, path.extname(input)) : 'api');

  function getArg(flag, def) {
    const i = args.indexOf(flag);
    return i !== -1 && args[i + 1] ? args[i + 1] : def;
  }

  if (!input) {
    console.error('Uso: node oas-externalize.js --file ./oas-output/my-api.yaml [--output ./oas-output]');
    process.exit(1);
  }

  const spec = input.endsWith('.json')
    ? JSON.parse(fs.readFileSync(input, 'utf8'))
    : yaml.load(fs.readFileSync(input, 'utf8'));

  const result = externalizeSpec(spec, { apiName, outputDir, format: 'yaml' });
  console.log(JSON.stringify(result, null, 2));
}
