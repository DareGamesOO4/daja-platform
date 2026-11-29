import { execFileSync } from 'node:child_process';
import { error, log } from 'node:console';
import { readFileSync } from 'node:fs';
import process from 'node:process';

const contractPath = 'packages/contracts/generated/openapi.json';
const base = process.argv[2];
if (!base || /^0+$/.test(base)) {
  log('No previous API contract commit was supplied');
  process.exit(0);
}
if (!/^[a-f0-9]{7,64}$/i.test(base)) throw new Error('Expected a Git commit SHA');

const previous = JSON.parse(
  execFileSync('git', ['show', `${base}:${contractPath}`], { encoding: 'utf8' })
);
const current = JSON.parse(readFileSync(contractPath, 'utf8'));
const changes = [];
const methods = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'trace']);
const normalize = (path) => path.replace(/^\/api\/v1(?=\/|$)/, '').replaceAll(/\{[^}]+\}/g, '{}');
const currentPaths = new Map(
  Object.entries(current.paths).map(([path, value]) => [normalize(path), value])
);
const mediaSchema = (value) => value?.content?.['application/json']?.schema;
const valuesMissingFrom = (from, to) => from.filter((value) => !to.includes(value));

function schema(ref, document) {
  if (!ref?.$ref?.startsWith('#/components/schemas/')) return ref;
  return document.components?.schemas?.[ref.$ref.split('/').at(-1)];
}

function compareSchema(oldRef, newRef, place, direction, seen = new Map()) {
  if (!oldRef) return;
  const old = schema(oldRef, previous);
  const next = schema(newRef, current);
  if (!old) return;
  if (!next) {
    changes.push(`${place}: documented schema removed`);
    return;
  }
  if (seen.get(old) === next) return;
  const nested = new Map(seen).set(old, next);
  const oldType =
    old.type ??
    old.oneOf
      ?.map((item) => item.type)
      .sort()
      .join('|');
  const newType =
    next.type ??
    next.oneOf
      ?.map((item) => item.type)
      .sort()
      .join('|');
  if (oldType && newType && oldType !== newType)
    changes.push(`${place}: type ${oldType} → ${newType}`);
  if (
    (direction === 'input' && old.nullable && !next.nullable) ||
    (direction === 'output' && !old.nullable && next.nullable)
  )
    changes.push(`${place}: nullability changed`);
  const affectedEnums =
    direction === 'input'
      ? next.enum && (!old.enum || valuesMissingFrom(old.enum, next.enum).length)
      : old.enum && (!next.enum || valuesMissingFrom(next.enum, old.enum).length);
  if (affectedEnums) changes.push(`${place}: incompatible enum change`);
  const oldRequired = old.required ?? [];
  const newRequired = next.required ?? [];
  const affected =
    direction === 'input'
      ? valuesMissingFrom(newRequired, oldRequired)
      : valuesMissingFrom(oldRequired, newRequired);
  for (const field of affected)
    changes.push(`${place}.${field}: incompatible required field change`);
  for (const [key, value] of Object.entries(old.properties ?? {})) {
    compareSchema(value, next.properties?.[key], `${place}.${key}`, direction, nested);
  }
  if (old.items) compareSchema(old.items, next.items, `${place}[]`, direction, nested);
}

for (const [path, item] of Object.entries(previous.paths)) {
  for (const [method, before] of Object.entries(item)) {
    if (!methods.has(method)) continue;
    const place = `${method.toUpperCase()} ${path}`;
    const after = currentPaths.get(normalize(path))?.[method];
    if (!after) {
      changes.push(`${place}: operation removed`);
      continue;
    }
    if (!before.requestBody?.required && after.requestBody?.required && before.requestBody) {
      changes.push(`${place}: optional request body became required`);
    }
    compareSchema(
      mediaSchema(before.requestBody),
      mediaSchema(after.requestBody),
      `${place} request`,
      'input'
    );
    const oldParameters = before.parameters ?? [];
    const newParameters = after.parameters ?? [];
    const parameterKey = (parameter) => `${parameter.in}:${parameter.name}`;
    for (const parameter of newParameters) {
      if (
        parameter.required &&
        parameter.in !== 'path' &&
        !oldParameters.some((old) => parameterKey(old) === parameterKey(parameter) && old.required)
      )
        changes.push(`${place}: required parameter ${parameterKey(parameter)} added`);
    }
    for (const parameter of oldParameters) {
      const replacement = newParameters.find(
        (candidate) => parameterKey(candidate) === parameterKey(parameter)
      );
      compareSchema(
        parameter.schema,
        replacement?.schema,
        `${place} ${parameterKey(parameter)}`,
        'input'
      );
    }
    for (const [status, response] of Object.entries(before.responses ?? {})) {
      const replacement = after.responses?.[status];
      if (!replacement) changes.push(`${place}: response ${status} removed`);
      else
        compareSchema(
          mediaSchema(response),
          mediaSchema(replacement),
          `${place} response ${status}`,
          'output'
        );
    }
  }
}
if (changes.length) {
  error(changes.join('\n'));
  process.exitCode = 1;
} else {
  log('No incompatible changes found in the documented API contract');
}
