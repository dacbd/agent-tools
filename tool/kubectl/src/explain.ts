import { badRequest, ToolError } from '@agent-tools/core';
import { groupVersionPath, type KubeClient } from './client.js';
import type { ApiResource } from './types.js';

interface Schema {
  $ref?: string;
  allOf?: Schema[];
  type?: string;
  format?: string;
  description?: string;
  enum?: unknown[];
  required?: string[];
  properties?: Record<string, Schema>;
  items?: Schema;
  additionalProperties?: Schema | boolean;
  'x-kubernetes-group-version-kind'?: { group: string; version: string; kind: string }[];
}

type Schemas = Record<string, Schema>;

/** Documents a resource, or one field of it, from the cluster's OpenAPI schema. */
export async function explainField(client: KubeClient, resource: ApiResource, field: string | undefined) {
  const document = await client.json<{ components?: { schemas?: Schemas } }>(
    'GET',
    `/openapi/v3${groupVersionPath(resource.groupVersion)}`,
  );
  const schemas = document.components?.schemas ?? {};
  const root = Object.values(schemas).find((schema) =>
    schema['x-kubernetes-group-version-kind']?.some(
      ({ group, version, kind }) =>
        group === resource.group && version === resource.version && kind === resource.kind,
    ),
  );
  if (!root) {
    throw new ToolError({
      reason: 'NoSchema',
      message: `The cluster does not publish a schema for ${resource.kind}`,
    });
  }

  let current = root;
  let typeName = resource.kind;
  let description = root.description;
  const walked: string[] = [];
  for (const key of field?.split('.') ?? []) {
    const properties = fieldsOf(current, schemas);
    const next = properties[key];
    if (!next) {
      throw badRequest(
        `${[resource.kind, ...walked].join('.')} has no field "${key}"`,
        `Its fields are: ${Object.keys(properties).join(', ') || 'none'}`,
      );
    }
    walked.push(key);
    typeName = typeOf(next, schemas);
    description = next.description ?? resolve(next, schemas).description;
    current = next;
  }

  const target = elementOf(current, schemas);
  const required = new Set(target.required);
  return {
    apiVersion: resource.groupVersion,
    kind: resource.kind,
    ...(field && { field }),
    type: typeName,
    description,
    ...(target.enum && { enum: target.enum }),
    fields: Object.entries(fieldsOf(current, schemas)).map(([name, schema]) => ({
      name,
      type: typeOf(schema, schemas),
      ...(required.has(name) && { required: true }),
      description: schema.description ?? resolve(schema, schemas).description,
    })),
  };
}

/** Follows a reference, which Kubernetes often wraps in a one-element `allOf`. */
function resolve(schema: Schema, schemas: Schemas): Schema {
  const reference = schema.$ref ?? schema.allOf?.[0]?.$ref;
  const name = reference?.split('/').pop();
  return (name && schemas[name]) || schema;
}

/** Looks through arrays and maps to the type of what they hold. */
function elementOf(schema: Schema, schemas: Schemas): Schema {
  const resolved = resolve(schema, schemas);
  if (resolved.items) return elementOf(resolved.items, schemas);
  if (typeof resolved.additionalProperties === 'object') {
    return elementOf(resolved.additionalProperties, schemas);
  }
  return resolved;
}

function fieldsOf(schema: Schema, schemas: Schemas): Record<string, Schema> {
  return elementOf(schema, schemas).properties ?? {};
}

function typeOf(schema: Schema, schemas: Schemas): string {
  const resolved = resolve(schema, schemas);
  if (resolved.items) return `[]${typeOf(resolved.items, schemas)}`;
  if (typeof resolved.additionalProperties === 'object') {
    return `map[string]${typeOf(resolved.additionalProperties, schemas)}`;
  }
  const reference = schema.$ref ?? schema.allOf?.[0]?.$ref;
  if (resolved.properties && reference) return reference.split('.').pop() ?? 'object';
  return resolved.type ?? resolved.format ?? 'any';
}
