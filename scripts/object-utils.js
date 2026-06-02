'use strict';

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

function sortKeys(obj) {
  if (Array.isArray(obj)) return obj.map(sortKeys);
  if (obj && typeof obj === 'object') {
    return Object.fromEntries(
      Object.keys(obj).sort().map(k => [k, sortKeys(obj[k])]),
    );
  }
  return obj;
}

function fingerprint(obj) {
  return JSON.stringify(sortKeys(obj));
}

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

module.exports = {
  walk,
  isInlineObject,
  sortKeys,
  fingerprint,
  deepClone,
};
