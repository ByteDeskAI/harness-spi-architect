// Polyglot MCP Server Codegen (`ts-kit`, `ts-zero-dep`, `go`, `py`, `swift`) & Black-Box Runtime TCK (`mcp-server-runtime@1`).
// Generates unified `MCP / CLI -> API` servers where CLI and MCP invoke the exact same in-process command registry.
import { spawn } from 'node:child_process';
import {
  toCamelCase,
  toPascalCase,
  type RawJsonSchema,
} from './normalizer.mts';
import type { GeneratedArtifactBundle, GeneratedFile } from './target.mts';
import { toSnakeCase } from './targets/py.mts';

export const MCP_SERVER_RUNTIME_TCK_CONTRACT = 'mcp-server-runtime@1' as const;

export type McpServerCodegenTarget = 'ts-kit' | 'ts-zero-dep' | 'go' | 'py' | 'swift';

export interface OperationServiceMetaV1 {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly summary?: string;
  readonly binaryName?: string;
  readonly packageName?: string;
  readonly goModule?: string;
  readonly pythonPackage?: string;
  readonly swiftPackage?: string;
}

export interface OperationEntryV1 {
  readonly id: string;
  readonly mcpName?: string;
  readonly cliCommand?: string;
  readonly title?: string;
  readonly summary: string;
  readonly description?: string;
  readonly readOnly: boolean;
  readonly destructive?: boolean;
  readonly idempotent?: boolean;
  readonly openWorld?: boolean;
  readonly inputSchema: RawJsonSchema;
  readonly outputSchema: RawJsonSchema;
  readonly tags?: readonly string[];
}

export interface OperationSpecV1 {
  readonly specVersion: '1.0';
  readonly service: OperationServiceMetaV1;
  readonly operations: readonly OperationEntryV1[];
}

export interface NormalizedOperationEntry {
  readonly id: string;
  readonly mcpName: string;
  readonly cliCommand: string;
  readonly cliTokens: readonly string[];
  readonly pascalName: string;
  readonly camelName: string;
  readonly snakeName: string;
  readonly title: string;
  readonly summary: string;
  readonly mcpDescription: string;
  readonly readOnly: boolean;
  readonly destructive: boolean;
  readonly idempotent: boolean;
  readonly openWorld: boolean;
  readonly inputSchema: RawJsonSchema;
  readonly outputSchema: RawJsonSchema;
  readonly tags: readonly string[];
}

export interface McpServerCodegenOptions {
  readonly target: McpServerCodegenTarget;
  readonly packageName?: string;
  readonly goModule?: string;
  readonly pythonPackage?: string;
  readonly swiftPackage?: string;
  readonly binaryName?: string;
  readonly headerComment?: string;
}

export class OperationSpecValidationError extends Error {
  readonly errors: readonly string[];

  constructor(errors: readonly string[]) {
    super(`Invalid OperationSpecV1 (${errors.length} error${errors.length === 1 ? '' : 's'}): ${errors.join('; ')}`);
    this.name = 'OperationSpecValidationError';
    this.errors = errors;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function toKebabCase(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
}

function deriveMcpName(id: string): string {
  return toSnakeCase(id.replace(/[^a-zA-Z0-9]+/g, '_')).replace(/^_+|_+$/g, '');
}

function deriveCliCommand(id: string): string {
  return id
    .split(/[./:_\s]+/)
    .map((segment) => toKebabCase(segment))
    .filter(Boolean)
    .join(' ');
}

export function formatMcpToolDescription(description: string, readOnly: boolean): string {
  const trimmed = description.trim();
  const withoutPrefix = trimmed.replace(/^\[WRITE\]\s*/i, '').trim();
  return readOnly ? withoutPrefix : `[WRITE] ${withoutPrefix}`;
}

function validateCanonicalOperationSpecV1(raw: Record<string, unknown>): OperationSpecV1 {
  const errors: string[] = [];
  const serviceRaw = raw.service;
  let serviceName = '';
  let serviceVersion = '';
  let toolPrefix = '';
  let serviceDescription: string | undefined;

  if (!isPlainRecord(serviceRaw)) {
    errors.push('service must be an object with name, toolPrefix, and version');
  } else {
    serviceName = asNonEmptyString(serviceRaw.name) ?? '';
    toolPrefix = asNonEmptyString(serviceRaw.toolPrefix) ?? '';
    serviceVersion = asNonEmptyString(serviceRaw.version) ?? '';
    serviceDescription = asNonEmptyString(serviceRaw.description);
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(serviceName)) {
      errors.push('service.name must be a kebab-case string');
    }
    if (!/^[a-z][a-z0-9_]*$/.test(toolPrefix)) {
      errors.push('service.toolPrefix must match /^[a-z][a-z0-9_]*$/');
    }
    if (!serviceVersion) {
      errors.push('service.version must be a non-empty string');
    }
  }

  const opsRaw = raw.operations;
  const validatedOps: OperationEntryV1[] = [];
  if (!Array.isArray(opsRaw) || opsRaw.length === 0) {
    errors.push('operations must be a non-empty array');
  } else {
    const seenIds = new Set<string>();
    const seenMcpNames = new Set<string>();
    const seenCliCommands = new Set<string>();

    for (let i = 0; i < opsRaw.length; i += 1) {
      const item = opsRaw[i];
      const prefix = `operations[${i}]`;
      if (!isPlainRecord(item)) {
        errors.push(`${prefix} must be an object`);
        continue;
      }

      const id = asNonEmptyString(item.id) ?? '';
      if (!/^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9_-]*)*$/.test(id)) {
        errors.push(`${prefix}.id must match /^[a-z][a-z0-9]*(?:\\.[a-z][a-z0-9_-]*)*$/`);
      } else if (seenIds.has(id)) {
        errors.push(`${prefix}.id "${id}" is duplicated`);
      } else {
        seenIds.add(id);
      }

      const cliRaw = isPlainRecord(item.cli) ? item.cli : null;
      const cliPath =
        cliRaw && Array.isArray(cliRaw.path) && cliRaw.path.length > 0 && cliRaw.path.every((s): s is string => typeof s === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s))
          ? cliRaw.path
          : null;
      const cliCommand = cliPath ? cliPath.join(' ') : '';
      if (!cliPath) {
        errors.push(`${prefix}.cli.path must be a non-empty array of kebab-case segments`);
      } else if (seenCliCommands.has(cliCommand)) {
        errors.push(`${prefix}.cli.path "${cliCommand}" is duplicated`);
      } else {
        seenCliCommands.add(cliCommand);
      }

      const mcpRaw = isPlainRecord(item.mcp) ? item.mcp : null;
      const mcpName = mcpRaw ? (asNonEmptyString(mcpRaw.name) ?? '') : '';
      const mcpTitle = mcpRaw ? (asNonEmptyString(mcpRaw.title) ?? '') : '';
      const mcpDescription = mcpRaw ? (asNonEmptyString(mcpRaw.description) ?? '') : '';
      if (!/^[a-z][a-z0-9_]*$/.test(mcpName)) {
        errors.push(`${prefix}.mcp.name must match /^[a-z][a-z0-9_]*$/`);
      } else if (seenMcpNames.has(mcpName)) {
        errors.push(`${prefix}.mcp.name "${mcpName}" is duplicated`);
      } else {
        seenMcpNames.add(mcpName);
      }
      if (!mcpTitle) errors.push(`${prefix}.mcp.title must be a non-empty string`);
      if (!mcpDescription) errors.push(`${prefix}.mcp.description must be a non-empty string`);

      const policyRaw = isPlainRecord(item.policy) ? item.policy : null;
      const access = policyRaw && (policyRaw.access === 'read' || policyRaw.access === 'write' || policyRaw.access === 'destructive')
        ? policyRaw.access
        : null;
      if (!access) {
        errors.push(`${prefix}.policy.access must be "read", "write", or "destructive"`);
      }

      if (!isPlainRecord(item.inputSchema)) {
        errors.push(`${prefix}.inputSchema must be a JSON Schema object`);
      }
      if (!isPlainRecord(item.outputSchema)) {
        errors.push(`${prefix}.outputSchema must be a JSON Schema object`);
      }

      if (id && cliPath && mcpName && mcpTitle && mcpDescription && access && isPlainRecord(item.inputSchema) && isPlainRecord(item.outputSchema)) {
        const cliSummary = asNonEmptyString(cliRaw?.summary) ?? mcpDescription;
        validatedOps.push({
          id,
          mcpName,
          cliCommand,
          title: mcpTitle,
          summary: cliSummary,
          description: mcpDescription,
          readOnly: access === 'read',
          destructive: access === 'destructive',
          ...(typeof policyRaw?.idempotent === 'boolean' ? { idempotent: policyRaw.idempotent } : {}),
          inputSchema: item.inputSchema as RawJsonSchema,
          outputSchema: item.outputSchema as RawJsonSchema,
        });
      }
    }
  }

  if (errors.length > 0) {
    throw new OperationSpecValidationError(errors);
  }

  return {
    specVersion: '1.0',
    service: {
      id: serviceName,
      name: serviceName,
      version: serviceVersion,
      ...(serviceDescription ? { summary: serviceDescription } : {}),
    },
    operations: validatedOps,
  };
}

export function validateOperationSpec(raw: unknown): OperationSpecV1 {
  const errors: string[] = [];
  if (!isPlainRecord(raw)) {
    throw new OperationSpecValidationError(['Root spec must be a JSON object']);
  }

  if (raw.specVersion === '1.0.0') {
    return validateCanonicalOperationSpecV1(raw);
  }

  if (raw.specVersion !== '1.0') {
    errors.push(`specVersion must be "1.0" or "1.0.0" (received ${JSON.stringify(raw.specVersion)})`);
  }

  const serviceRaw = raw.service;
  let serviceId = '';
  let serviceName = '';
  let serviceVersion = '';
  let serviceSummary: string | undefined;
  let binaryName: string | undefined;
  let packageName: string | undefined;
  let goModule: string | undefined;
  let pythonPackage: string | undefined;
  let swiftPackage: string | undefined;

  if (!isPlainRecord(serviceRaw)) {
    errors.push('service must be an object with id, name, and version');
  } else {
    serviceId = asNonEmptyString(serviceRaw.id) ?? '';
    serviceName = asNonEmptyString(serviceRaw.name) ?? '';
    serviceVersion = asNonEmptyString(serviceRaw.version) ?? '';
    if (!serviceId) errors.push('service.id must be a non-empty string');
    if (!serviceName) errors.push('service.name must be a non-empty string');
    if (!serviceVersion) errors.push('service.version must be a non-empty string');
    serviceSummary = asNonEmptyString(serviceRaw.summary);
    binaryName = asNonEmptyString(serviceRaw.binaryName);
    packageName = asNonEmptyString(serviceRaw.packageName);
    goModule = asNonEmptyString(serviceRaw.goModule);
    pythonPackage = asNonEmptyString(serviceRaw.pythonPackage);
    swiftPackage = asNonEmptyString(serviceRaw.swiftPackage);
  }

  const opsRaw = raw.operations;
  const validatedOps: OperationEntryV1[] = [];
  if (!Array.isArray(opsRaw) || opsRaw.length === 0) {
    errors.push('operations must be a non-empty array');
  } else {
    const seenIds = new Set<string>();
    const seenMcpNames = new Set<string>();
    const seenCliCommands = new Set<string>();

    for (let i = 0; i < opsRaw.length; i += 1) {
      const item = opsRaw[i];
      const prefix = `operations[${i}]`;
      if (!isPlainRecord(item)) {
        errors.push(`${prefix} must be an object`);
        continue;
      }

      const id = asNonEmptyString(item.id);
      if (!id) {
        errors.push(`${prefix}.id must be a non-empty string`);
      } else if (seenIds.has(id)) {
        errors.push(`${prefix}.id "${id}" is duplicated`);
      } else {
        seenIds.add(id);
      }

      const summary = asNonEmptyString(item.summary);
      if (!summary) {
        errors.push(`${prefix}.summary must be a non-empty string`);
      }

      if (typeof item.readOnly !== 'boolean') {
        errors.push(`${prefix}.readOnly must be a boolean`);
      }

      if (!isPlainRecord(item.inputSchema)) {
        errors.push(`${prefix}.inputSchema must be a JSON Schema object`);
      }

      if (!isPlainRecord(item.outputSchema)) {
        errors.push(`${prefix}.outputSchema must be a JSON Schema object`);
      }

      const mcpName = asNonEmptyString(item.mcpName) ?? (id ? deriveMcpName(id) : '');
      if (mcpName) {
        if (!/^[a-z][a-z0-9_-]*$/i.test(mcpName)) {
          errors.push(`${prefix}.mcpName "${mcpName}" must match /^[a-z][a-z0-9_-]*$/i`);
        } else if (seenMcpNames.has(mcpName)) {
          errors.push(`${prefix}.mcpName "${mcpName}" is duplicated`);
        } else {
          seenMcpNames.add(mcpName);
        }
      }

      const cliCommand = asNonEmptyString(item.cliCommand) ?? (id ? deriveCliCommand(id) : '');
      if (cliCommand) {
        if (seenCliCommands.has(cliCommand)) {
          errors.push(`${prefix}.cliCommand "${cliCommand}" is duplicated`);
        } else {
          seenCliCommands.add(cliCommand);
        }
      }

      const tagsRaw = item.tags;
      let tags: string[] | undefined;
      if (tagsRaw !== undefined) {
        if (!Array.isArray(tagsRaw) || !tagsRaw.every((t) => typeof t === 'string')) {
          errors.push(`${prefix}.tags must be an array of strings`);
        } else {
          tags = [...tagsRaw];
        }
      }

      if (id && summary && typeof item.readOnly === 'boolean' && isPlainRecord(item.inputSchema) && isPlainRecord(item.outputSchema)) {
        validatedOps.push({
          id,
          mcpName,
          cliCommand,
          ...(asNonEmptyString(item.title) ? { title: asNonEmptyString(item.title) } : {}),
          summary,
          ...(asNonEmptyString(item.description) ? { description: asNonEmptyString(item.description) } : {}),
          readOnly: item.readOnly,
          ...(typeof item.destructive === 'boolean' ? { destructive: item.destructive } : {}),
          ...(typeof item.idempotent === 'boolean' ? { idempotent: item.idempotent } : {}),
          ...(typeof item.openWorld === 'boolean' ? { openWorld: item.openWorld } : {}),
          inputSchema: item.inputSchema as RawJsonSchema,
          outputSchema: item.outputSchema as RawJsonSchema,
          ...(tags ? { tags } : {}),
        });
      }
    }
  }

  if (errors.length > 0) {
    throw new OperationSpecValidationError(errors);
  }

  return {
    specVersion: '1.0',
    service: {
      id: serviceId,
      name: serviceName,
      version: serviceVersion,
      ...(serviceSummary ? { summary: serviceSummary } : {}),
      ...(binaryName ? { binaryName } : {}),
      ...(packageName ? { packageName } : {}),
      ...(goModule ? { goModule } : {}),
      ...(pythonPackage ? { pythonPackage } : {}),
      ...(swiftPackage ? { swiftPackage } : {}),
    },
    operations: validatedOps,
  };
}

function normalizeOperations(spec: OperationSpecV1): readonly NormalizedOperationEntry[] {
  return spec.operations.map((op) => {
    const mcpName = op.mcpName ?? deriveMcpName(op.id);
    const cliCommand = op.cliCommand ?? deriveCliCommand(op.id);
    const cliTokens = cliCommand.split(/\s+/).filter(Boolean);
    const pascalName = toPascalCase(op.id);
    const camelName = toCamelCase(op.id);
    const snakeName = toSnakeCase(mcpName);
    const baseDescription = op.description ?? op.summary;
    const mcpDescription = formatMcpToolDescription(baseDescription, op.readOnly);
    return {
      id: op.id,
      mcpName,
      cliCommand,
      cliTokens,
      pascalName,
      camelName,
      snakeName,
      title: op.title ?? pascalName,
      summary: op.summary,
      mcpDescription,
      readOnly: op.readOnly,
      destructive: op.destructive ?? !op.readOnly,
      idempotent: op.idempotent ?? op.readOnly,
      openWorld: op.openWorld ?? false,
      inputSchema: op.inputSchema,
      outputSchema: op.outputSchema,
      tags: op.tags ?? [],
    };
  });
}

interface NormalizedSpecContext {
  readonly spec: OperationSpecV1;
  readonly operations: readonly NormalizedOperationEntry[];
  readonly options: McpServerCodegenOptions;
  readonly servicePascal: string;
  readonly serviceSlug: string;
  readonly binaryName: string;
  readonly packageName: string;
  readonly goModule: string;
  readonly pythonPackage: string;
  readonly swiftPackage: string;
  readonly headerComment: string;
}

function buildContext(spec: OperationSpecV1, options: McpServerCodegenOptions): NormalizedSpecContext {
  const operations = normalizeOperations(spec);
  const serviceSlug = toKebabCase(spec.service.id) || 'mcp-service';
  const servicePascal = toPascalCase(serviceSlug) || 'McpService';
  const binaryName = options.binaryName ?? spec.service.binaryName ?? serviceSlug;
  const packageName = options.packageName ?? spec.service.packageName ?? `@helms-ai/${serviceSlug}`;
  const goModule = options.goModule ?? spec.service.goModule ?? `github.com/Helms-AI/${serviceSlug}`;
  const pythonPackage = options.pythonPackage ?? spec.service.pythonPackage ?? toSnakeCase(serviceSlug);
  const swiftPackage = options.swiftPackage ?? spec.service.swiftPackage ?? servicePascal;
  const headerComment =
    options.headerComment ??
    `Generated by harness-spi mcp-server codegen (${options.target}) for ${spec.service.id}@${spec.service.version}.`;

  return {
    spec,
    operations,
    options,
    servicePascal,
    serviceSlug,
    binaryName,
    packageName,
    goModule,
    pythonPackage,
    swiftPackage,
    headerComment,
  };
}

function renderSchemaFieldsTs(schema: RawJsonSchema, fallbackName: string): string {
  const props = isPlainRecord(schema.properties) ? schema.properties : null;
  if (!props || Object.keys(props).length === 0) {
    return `export type ${fallbackName} = Record<string, never>;`;
  }
  const requiredSet = new Set(Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === 'string') : []);
  const lines = [`export interface ${fallbackName} {`];
  for (const [key, propVal] of Object.entries(props)) {
    const propSchema = isPlainRecord(propVal) ? (propVal as RawJsonSchema) : {};
    const tsType = jsonSchemaToTsType(propSchema);
    const opt = requiredSet.has(key) ? '' : '?';
    const safeKey = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
    lines.push(`  readonly ${safeKey}${opt}: ${tsType};`);
  }
  lines.push('}');
  return lines.join('\n');
}

function jsonSchemaToTsType(schema: RawJsonSchema): string {
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum.map((v) => JSON.stringify(v)).join(' | ');
  }
  switch (schema.type) {
    case 'string':
      return 'string';
    case 'number':
    case 'integer':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'null':
      return 'null';
    case 'array': {
      const items = isPlainRecord(schema.items) ? (schema.items as RawJsonSchema) : {};
      return `readonly (${jsonSchemaToTsType(items)})[]`;
    }
    case 'object': {
      const props = isPlainRecord(schema.properties) ? schema.properties : null;
      if (!props || Object.keys(props).length === 0) return 'Record<string, unknown>';
      const req = new Set(Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === 'string') : []);
      const fields = Object.entries(props).map(([k, v]) => {
        const safe = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
        const t = isPlainRecord(v) ? jsonSchemaToTsType(v as RawJsonSchema) : 'unknown';
        return `readonly ${safe}${req.has(k) ? '' : '?'}: ${t}`;
      });
      return `{ ${fields.join('; ')} }`;
    }
    default:
      return 'unknown';
  }
}

function renderSchemaStructGo(schema: RawJsonSchema, structName: string): string {
  const props = isPlainRecord(schema.properties) ? schema.properties : null;
  if (!props || Object.keys(props).length === 0) {
    return `type ${structName} struct{}`;
  }
  const requiredSet = new Set(Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === 'string') : []);
  const lines = [`type ${structName} struct {`];
  for (const [key, propVal] of Object.entries(props)) {
    const propSchema = isPlainRecord(propVal) ? (propVal as RawJsonSchema) : {};
    const fieldName = toPascalCase(key) || 'Field';
    const goType = jsonSchemaToGoType(propSchema, !requiredSet.has(key));
    const omitempty = requiredSet.has(key) ? '' : ',omitempty';
    lines.push(`\t${fieldName} ${goType} \`json:"${key}${omitempty}"\``);
  }
  lines.push('}');
  return lines.join('\n');
}

function jsonSchemaToGoType(schema: RawJsonSchema, optional: boolean): string {
  const ptr = (base: string): string => (optional ? `*${base}` : base);
  switch (schema.type) {
    case 'string':
      return ptr('string');
    case 'integer':
      return ptr('int64');
    case 'number':
      return ptr('float64');
    case 'boolean':
      return ptr('bool');
    case 'array': {
      const items = isPlainRecord(schema.items) ? (schema.items as RawJsonSchema) : {};
      return `[]${jsonSchemaToGoType(items, false)}`;
    }
    case 'object':
      return 'map[string]any';
    default:
      return 'any';
  }
}

function renderSchemaTypedDictPy(schema: RawJsonSchema, className: string): string {
  const props = isPlainRecord(schema.properties) ? schema.properties : null;
  if (!props || Object.keys(props).length === 0) {
    return `class ${className}(TypedDict):\n    pass`;
  }
  const requiredSet = new Set(Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === 'string') : []);
  const lines = [`class ${className}(TypedDict, total=False):`];
  for (const [key, propVal] of Object.entries(props)) {
    const propSchema = isPlainRecord(propVal) ? (propVal as RawJsonSchema) : {};
    const pyType = jsonSchemaToPyType(propSchema);
    const annotation = requiredSet.has(key) ? `Required[${pyType}]` : `NotRequired[${pyType}]`;
    lines.push(`    ${toSnakeCase(key)}: ${annotation}`);
  }
  return lines.join('\n');
}

function jsonSchemaToPyType(schema: RawJsonSchema): string {
  switch (schema.type) {
    case 'string':
      return 'str';
    case 'integer':
      return 'int';
    case 'number':
      return 'float';
    case 'boolean':
      return 'bool';
    case 'null':
      return 'None';
    case 'array': {
      const items = isPlainRecord(schema.items) ? (schema.items as RawJsonSchema) : {};
      return `list[${jsonSchemaToPyType(items)}]`;
    }
    case 'object':
      return 'dict[str, object]';
    default:
      return 'object';
  }
}

function emitTsSharedTypes(ctx: NormalizedSpecContext): string {
  const opDecls = ctx.operations.map((op) => {
    const inputDecl = renderSchemaFieldsTs(op.inputSchema, `${op.pascalName}Input`);
    const outputDecl = renderSchemaFieldsTs(op.outputSchema, `${op.pascalName}Output`);
    return `${inputDecl}\n\n${outputDecl}`;
  });

  const handlerMethods = ctx.operations.map(
    (op) => `  readonly ${op.camelName}: (input: ${op.pascalName}Input, ctx: OperationCallContext) => Promise<${op.pascalName}Output> | ${op.pascalName}Output;`,
  );

  const opIdUnion = ctx.operations.map((op) => JSON.stringify(op.id)).join(' | ');
  const specEntries = ctx.operations.map((op) => {
    const schemaWithReadOnly = { ...op.inputSchema, 'x-mcp-read-only': op.readOnly };
    return `  {
    id: ${JSON.stringify(op.id)},
    mcpName: ${JSON.stringify(op.mcpName)},
    cliCommand: ${JSON.stringify(op.cliCommand)},
    cliTokens: ${JSON.stringify(op.cliTokens)},
    title: ${JSON.stringify(op.title)},
    summary: ${JSON.stringify(op.summary)},
    mcpDescription: ${JSON.stringify(op.mcpDescription)},
    readOnly: ${String(op.readOnly)},
    destructive: ${String(op.destructive)},
    idempotent: ${String(op.idempotent)},
    openWorld: ${String(op.openWorld)},
    inputSchema: ${JSON.stringify(schemaWithReadOnly)},
    outputSchema: ${JSON.stringify(op.outputSchema)},
  }`;
  });

  return `// ${ctx.headerComment}
export interface OperationCallContext {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

export type OperationId = ${opIdUnion};

export interface OperationMetadata {
  readonly id: OperationId;
  readonly mcpName: string;
  readonly cliCommand: string;
  readonly cliTokens: readonly string[];
  readonly title: string;
  readonly summary: string;
  readonly mcpDescription: string;
  readonly readOnly: boolean;
  readonly destructive: boolean;
  readonly idempotent: boolean;
  readonly openWorld: boolean;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema: Record<string, unknown>;
}

${opDecls.join('\n\n')}

export interface ${ctx.servicePascal}Handlers {
${handlerMethods.join('\n')}
}

export const SERVICE_META = {
  id: ${JSON.stringify(ctx.spec.service.id)},
  name: ${JSON.stringify(ctx.spec.service.name)},
  version: ${JSON.stringify(ctx.spec.service.version)},
  binaryName: ${JSON.stringify(ctx.binaryName)},
} as const;

export const OPERATION_SPECS: readonly OperationMetadata[] = [
${specEntries.join(',\n')}
];
`;
}

function emitTsSharedRegistry(ctx: NormalizedSpecContext): string {
  const dispatchCases = ctx.operations.map(
    (op) => `      case ${JSON.stringify(op.id)}:
        return handlers.${op.camelName}(input as ${op.pascalName}Input, ctx);`,
  );

  const typeImports = ctx.operations.flatMap((op) => [`type ${op.pascalName}Input`]);

  return `// ${ctx.headerComment}
// Unified in-process command registry shared by both CLI and MCP (\`MCP / CLI -> API\`).
import {
  OPERATION_SPECS,
  type ${ctx.servicePascal}Handlers,
  type OperationCallContext,
  type OperationId,
  type OperationMetadata,
  ${typeImports.join(',\n  ')},
} from './types.mts';

export interface OperationRegistry {
  list(): readonly OperationMetadata[];
  findByMcpName(name: string): OperationMetadata | undefined;
  findByCliTokens(tokens: readonly string[]): OperationMetadata | undefined;
  invoke(id: OperationId, input: Record<string, unknown>, ctx: OperationCallContext): Promise<unknown>;
}

export function createOperationRegistry(handlers: ${ctx.servicePascal}Handlers): OperationRegistry {
  const byMcp = new Map<string, OperationMetadata>();
  for (const op of OPERATION_SPECS) {
    byMcp.set(op.mcpName, op);
  }

  return {
    list(): readonly OperationMetadata[] {
      return OPERATION_SPECS;
    },
    findByMcpName(name: string): OperationMetadata | undefined {
      return byMcp.get(name);
    },
    findByCliTokens(tokens: readonly string[]): OperationMetadata | undefined {
      return OPERATION_SPECS.find(
        (op) => op.cliTokens.length <= tokens.length && op.cliTokens.every((tok, idx) => tokens[idx] === tok),
      );
    },
    async invoke(id: OperationId, input: Record<string, unknown>, ctx: OperationCallContext): Promise<unknown> {
      switch (id) {
${dispatchCases.join('\n')}
        default:
          throw new Error(\`Unknown operation: \${String(id)}\`);
      }
    },
  };
}
`;
}

function emitTsSharedCli(ctx: NormalizedSpecContext): string {
  return `// ${ctx.headerComment}
// In-process CLI adapter backed by the unified command registry (\`MCP / CLI -> API\`).
import type { OperationRegistry } from './registry.mts';
import type { OperationCallContext } from './types.mts';

export interface CliExecutionResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly result?: unknown;
  readonly error?: string;
}

function parseCliArgs(argv: readonly string[]): { readonly positional: string[]; readonly input: Record<string, unknown> } {
  const positional: string[] = [];
  const input: Record<string, unknown> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--input-json' && argv[i + 1] !== undefined) {
      const parsed: unknown = JSON.parse(argv[i + 1]!);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        Object.assign(input, parsed as Record<string, unknown>);
      }
      i += 1;
      continue;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        const key = token.slice(2, eq);
        const rawVal = token.slice(eq + 1);
        input[key] = parseScalar(rawVal);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          input[key] = parseScalar(next);
          i += 1;
        } else {
          input[key] = true;
        }
      }
    } else {
      positional.push(token);
    }
  }
  return { positional, input };
}

function parseScalar(raw: string): unknown {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (/^-?\\d+(\\.\\d+)?$/.test(raw)) return Number(raw);
  return raw;
}

export async function runCli(
  argv: readonly string[],
  registry: OperationRegistry,
  ctx: OperationCallContext = { cwd: process.cwd(), env: process.env },
): Promise<CliExecutionResult> {
  const { positional, input } = parseCliArgs(argv);
  const op = registry.findByCliTokens(positional);
  if (!op) {
    return { ok: false, exitCode: 1, error: \`Unknown command: \${positional.join(' ')}\` };
  }
  try {
    const result = await registry.invoke(op.id, input, ctx);
    return { ok: true, exitCode: 0, result };
  } catch (err) {
    return { ok: false, exitCode: 1, error: err instanceof Error ? err.message : String(err) };
  }
}
`;
}

function emitTsSharedClient(ctx: NormalizedSpecContext): string {
  const typeImports = ctx.operations.flatMap((op) => [`type ${op.pascalName}Input`, `type ${op.pascalName}Output`]);
  const clientMethods = ctx.operations.map(
    (op) => `  ${op.camelName}(input: ${op.pascalName}Input): Promise<${op.pascalName}Output>;`,
  );
  const implMethods = ctx.operations.map(
    (op) => `    ${op.camelName}(input: ${op.pascalName}Input): Promise<${op.pascalName}Output> {
      return transport.call<${op.pascalName}Input, ${op.pascalName}Output>(${JSON.stringify(op.mcpName)}, input);
    }`,
  );

  return `// ${ctx.headerComment}
// Typed client SDK for ${ctx.spec.service.name}.
import { ${typeImports.join(', ')} } from './types.mts';

export interface McpClientTransport {
  call<TInput, TOutput>(toolName: string, input: TInput): Promise<TOutput>;
}

export interface ${ctx.servicePascal}Client {
${clientMethods.join('\n')}
}

export function create${ctx.servicePascal}Client(transport: McpClientTransport): ${ctx.servicePascal}Client {
  return {
${implMethods.join(',\n')}
  };
}
`;
}

/**
 * GoF Strategy interface for target-specific MCP server emitters.
 */
export interface McpServerTargetEmitter {
  readonly targetId: McpServerCodegenTarget;
  emit(ctx: NormalizedSpecContext): GeneratedArtifactBundle;
}

class TsKitMcpEmitter implements McpServerTargetEmitter {
  readonly targetId: McpServerCodegenTarget = 'ts-kit';

  emit(ctx: NormalizedSpecContext): GeneratedArtifactBundle {
    const mcpSrc = `// ${ctx.headerComment}
// MCP Server adapter targeting @helms-ai/mcp-kit-ts (in-process \`MCP / CLI -> API\`).
import { createMcpServer, type McpServerInstance } from '@helms-ai/mcp-kit-ts';
import type { OperationRegistry } from './registry.mts';
import { SERVICE_META, type OperationCallContext } from './types.mts';

export function registerOperationTools(
  server: McpServerInstance,
  registry: OperationRegistry,
  ctx: OperationCallContext = { cwd: process.cwd(), env: process.env },
): McpServerInstance {
  for (const op of registry.list()) {
    server.registerTool({
      name: op.mcpName,
      title: op.title,
      description: op.mcpDescription,
      inputSchema: op.inputSchema,
      annotations: {
        readOnlyHint: op.readOnly,
        destructiveHint: op.destructive,
        idempotentHint: op.idempotent,
        openWorldHint: op.openWorld,
      },
      _meta: { 'x-mcp-read-only': op.readOnly },
      handler: async (args: Record<string, unknown>) => registry.invoke(op.id, args, ctx),
    });
  }
  return server;
}

export function build${ctx.servicePascal}McpServer(
  registry: OperationRegistry,
  ctx?: OperationCallContext,
): McpServerInstance {
  const server = createMcpServer({
    name: SERVICE_META.id,
    version: SERVICE_META.version,
  });
  return registerOperationTools(server, registry, ctx);
}
`;

    const manifest = JSON.stringify(
      {
        name: ctx.packageName,
        version: ctx.spec.service.version,
        type: 'module',
        bin: { [ctx.binaryName]: './src/cli.mts' },
        dependencies: { '@helms-ai/mcp-kit-ts': '^1.0.0' },
        engines: { node: '>=22.18.0' },
      },
      null,
      2,
    );

    const files: GeneratedFile[] = [
      { path: 'src/types.mts', content: emitTsSharedTypes(ctx), kind: 'models' },
      { path: 'src/registry.mts', content: emitTsSharedRegistry(ctx), kind: 'kernel' },
      { path: 'src/cli.mts', content: emitTsSharedCli(ctx), kind: 'provider' },
      { path: 'src/mcp.mts', content: mcpSrc, kind: 'provider' },
      { path: 'src/client.mts', content: emitTsSharedClient(ctx), kind: 'client' },
      { path: 'package.json', content: `${manifest}\n`, kind: 'manifest' },
    ];

    return {
      targetId: this.targetId,
      contractId: ctx.spec.service.id,
      contractVersion: ctx.spec.service.version,
      files,
    };
  }
}

class TsZeroDepMcpEmitter implements McpServerTargetEmitter {
  readonly targetId: McpServerCodegenTarget = 'ts-zero-dep';

  emit(ctx: NormalizedSpecContext): GeneratedArtifactBundle {
    const mcpSrc = `// ${ctx.headerComment}
// Zero-dependency JSON-RPC 2.0 stdio MCP Server (in-process \`MCP / CLI -> API\`).
import readline from 'node:readline';
import type { OperationRegistry } from './registry.mts';
import { SERVICE_META, type OperationCallContext } from './types.mts';

export interface JsonRpcRequest {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  readonly jsonrpc: '2.0';
  readonly id: string | number | null;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code: number; readonly message: string };
}

export async function handleMcpRpc(
  req: JsonRpcRequest | null,
  registry: OperationRegistry,
  ctx: OperationCallContext = { cwd: process.cwd(), env: process.env },
): Promise<JsonRpcResponse | null> {
  if (!req || typeof req !== 'object') return null;
  const id = req.id ?? null;
  const method = req.method;
  if (typeof method !== 'string') {
    return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } };
  }
  if (method.startsWith('notifications/')) return null;

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: SERVICE_META.id, version: SERVICE_META.version },
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: registry.list().map((op) => ({
          name: op.mcpName,
          title: op.title,
          description: op.mcpDescription,
          inputSchema: op.inputSchema,
          annotations: {
            readOnlyHint: op.readOnly,
            destructiveHint: op.destructive,
            idempotentHint: op.idempotent,
            openWorldHint: op.openWorld,
          },
          _meta: { 'x-mcp-read-only': op.readOnly },
        })),
      },
    };
  }

  if (method === 'tools/call') {
    const params = req.params ?? {};
    const name = typeof params.name === 'string' ? params.name : '';
    const op = registry.findByMcpName(name);
    if (!op) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: \`Unknown tool: \${name}\` } };
    }
    const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
      ? (params.arguments as Record<string, unknown>)
      : {};
    try {
      const data = await registry.invoke(op.id, args, ctx);
      const isError = Boolean(data && typeof data === 'object' && 'ok' in data && (data as { ok?: unknown }).ok === false);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          structuredContent: data && typeof data === 'object' ? (data as Record<string, unknown>) : { value: data },
          ...(isError ? { isError: true } : {}),
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message }) }],
          structuredContent: { ok: false, error: message },
          isError: true,
        },
      };
    }
  }

  return { jsonrpc: '2.0', id, error: { code: -32601, message: \`Method not found: \${method}\` } };
}

export function startMcpStdioServer(
  registry: OperationRegistry,
  ctx: OperationCallContext = { cwd: process.cwd(), env: process.env },
): void {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    void (async () => {
      try {
        const parsed = JSON.parse(trimmed) as JsonRpcRequest;
        const resp = await handleMcpRpc(parsed, registry, ctx);
        if (resp) process.stdout.write(\`\${JSON.stringify(resp)}\\n\`);
      } catch {
        process.stdout.write(\`\${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\\n\`);
      }
    })();
  });
}
`;

    const manifest = JSON.stringify(
      {
        name: ctx.packageName,
        version: ctx.spec.service.version,
        type: 'module',
        bin: { [ctx.binaryName]: './src/cli.mts' },
        dependencies: {},
        engines: { node: '>=22.18.0' },
      },
      null,
      2,
    );

    const files: GeneratedFile[] = [
      { path: 'src/types.mts', content: emitTsSharedTypes(ctx), kind: 'models' },
      { path: 'src/registry.mts', content: emitTsSharedRegistry(ctx), kind: 'kernel' },
      { path: 'src/cli.mts', content: emitTsSharedCli(ctx), kind: 'provider' },
      { path: 'src/mcp.mts', content: mcpSrc, kind: 'provider' },
      { path: 'src/client.mts', content: emitTsSharedClient(ctx), kind: 'client' },
      { path: 'package.json', content: `${manifest}\n`, kind: 'manifest' },
    ];

    return {
      targetId: this.targetId,
      contractId: ctx.spec.service.id,
      contractVersion: ctx.spec.service.version,
      files,
    };
  }
}

class GoMcpEmitter implements McpServerTargetEmitter {
  readonly targetId: McpServerCodegenTarget = 'go';

  emit(ctx: NormalizedSpecContext): GeneratedArtifactBundle {
    const pkgName = toSnakeCase(ctx.serviceSlug).replace(/[^a-z0-9]/g, '') || 'mcpserver';
    const structs = ctx.operations.map(
      (op) =>
        `${renderSchemaStructGo(op.inputSchema, `${op.pascalName}Input`)}\n\n${renderSchemaStructGo(op.outputSchema, `${op.pascalName}Output`)}`,
    );
    const handlerMethods = ctx.operations.map(
      (op) => `\t${op.pascalName}(ctx context.Context, input ${op.pascalName}Input) (${op.pascalName}Output, error)`,
    );
    const metaRows = ctx.operations.map(
      (op) => `\t{
\t\tID:             ${JSON.stringify(op.id)},
\t\tMCPName:        ${JSON.stringify(op.mcpName)},
\t\tCLICommand:     ${JSON.stringify(op.cliCommand)},
\t\tTitle:          ${JSON.stringify(op.title)},
\t\tSummary:        ${JSON.stringify(op.summary)},
\t\tMCPDescription: ${JSON.stringify(op.mcpDescription)},
\t\tReadOnly:       ${String(op.readOnly)},
\t\tDestructive:    ${String(op.destructive)},
\t\tIdempotent:     ${String(op.idempotent)},
\t\tInputSchema:    ${JSON.stringify(JSON.stringify({ ...op.inputSchema, 'x-mcp-read-only': op.readOnly }))},
\t},`,
    );

    const typesGo = `// ${ctx.headerComment}
package ${pkgName}

import "context"

type OperationMeta struct {
	ID             string
	MCPName        string
	CLICommand     string
	Title          string
	Summary        string
	MCPDescription string
	ReadOnly       bool
	Destructive    bool
	Idempotent     bool
	InputSchema    string
}

${structs.join('\n\n')}

type Handlers interface {
${handlerMethods.join('\n')}
}

var Operations = []OperationMeta{
${metaRows.join('\n')}
}
`;

    const dispatchCases = ctx.operations.map(
      (op) => `\tcase ${JSON.stringify(op.id)}:
\t\tvar in ${op.pascalName}Input
\t\tif len(rawInput) > 0 {
\t\t\tif err := json.Unmarshal(rawInput, &in); err != nil {
\t\t\t\treturn nil, err
\t\t\t}
\t\t}
\t\treturn r.handlers.${op.pascalName}(ctx, in)`,
    );

    const registryGo = `// ${ctx.headerComment}
// Unified in-process command registry shared by both CLI and MCP (\`MCP / CLI -> API\`).
package ${pkgName}

import (
	"context"
	"encoding/json"
	"fmt"
)

type Registry struct {
	handlers Handlers
}

func NewRegistry(h Handlers) *Registry {
	return &Registry{handlers: h}
}

func (r *Registry) List() []OperationMeta {
	return Operations
}

func (r *Registry) Dispatch(ctx context.Context, opID string, rawInput json.RawMessage) (any, error) {
	switch opID {
${dispatchCases.join('\n')}
	default:
		return nil, fmt.Errorf("unknown operation: %s", opID)
	}
}
`;

    const cliGo = `// ${ctx.headerComment}
package ${pkgName}

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
)

func RunCLI(ctx context.Context, args []string, reg *Registry, rawInput json.RawMessage) (any, error) {
	cmd := strings.Join(args, " ")
	for _, op := range reg.List() {
		if op.CLICommand == cmd {
			return reg.Dispatch(ctx, op.ID, rawInput)
		}
	}
	return nil, fmt.Errorf("unknown command: %s", cmd)
}
`;

    const mcpGo = `// ${ctx.headerComment}
// MCP registration targeting github.com/Helms-AI/mcp-kit-go (in-process \`MCP / CLI -> API\`).
package ${pkgName}

import (
	"context"
	"encoding/json"

	mcpkit "github.com/Helms-AI/mcp-kit-go"
)

func RegisterTools(srv *mcpkit.Server, reg *Registry) {
	for _, op := range reg.List() {
		meta := op
		srv.RegisterTool(mcpkit.ToolDefinition{
			Name:        meta.MCPName,
			Title:       meta.Title,
			Description: meta.MCPDescription,
			InputSchema: json.RawMessage(meta.InputSchema),
			ReadOnly:    meta.ReadOnly,
			Destructive: meta.Destructive,
			Idempotent:  meta.Idempotent,
		}, func(ctx context.Context, raw json.RawMessage) (any, error) {
			return reg.Dispatch(ctx, meta.ID, raw)
		})
	}
}
`;

    const clientMethods = ctx.operations.map(
      (op) => `func (c *Client) ${op.pascalName}(ctx context.Context, in ${op.pascalName}Input) (${op.pascalName}Output, error) {
	var out ${op.pascalName}Output
	err := c.transport.Call(ctx, ${JSON.stringify(op.mcpName)}, in, &out)
	return out, err
}`,
    );

    const clientGo = `// ${ctx.headerComment}
package ${pkgName}

import "context"

type ClientTransport interface {
	Call(ctx context.Context, toolName string, in any, out any) error
}

type Client struct {
	transport ClientTransport
}

func NewClient(t ClientTransport) *Client {
	return &Client{transport: t}
}

${clientMethods.join('\n\n')}
`;

    const goMod = `module ${ctx.goModule}

go 1.24

require github.com/Helms-AI/mcp-kit-go v0.1.0
`;

    const files: GeneratedFile[] = [
      { path: 'types.go', content: typesGo, kind: 'models' },
      { path: 'registry.go', content: registryGo, kind: 'kernel' },
      { path: 'cli.go', content: cliGo, kind: 'provider' },
      { path: 'mcp.go', content: mcpGo, kind: 'provider' },
      { path: 'client.go', content: clientGo, kind: 'client' },
      { path: 'go.mod', content: goMod, kind: 'manifest' },
    ];

    return {
      targetId: this.targetId,
      contractId: ctx.spec.service.id,
      contractVersion: ctx.spec.service.version,
      files,
    };
  }
}

class PyMcpEmitter implements McpServerTargetEmitter {
  readonly targetId: McpServerCodegenTarget = 'py';

  emit(ctx: NormalizedSpecContext): GeneratedArtifactBundle {
    const typedDicts = ctx.operations.map(
      (op) =>
        `${renderSchemaTypedDictPy(op.inputSchema, `${op.pascalName}Input`)}\n\n${renderSchemaTypedDictPy(op.outputSchema, `${op.pascalName}Output`)}`,
    );
    const protocolMethods = ctx.operations.map(
      (op) => `    def ${op.snakeName}(self, payload: ${op.pascalName}Input) -> ${op.pascalName}Output: ...`,
    );
    const specEntries = ctx.operations.map((op) => {
      const schema = { ...op.inputSchema, 'x-mcp-read-only': op.readOnly };
      return `    OperationMeta(
        id=${JSON.stringify(op.id)},
        mcp_name=${JSON.stringify(op.mcpName)},
        cli_command=${JSON.stringify(op.cliCommand)},
        title=${JSON.stringify(op.title)},
        summary=${JSON.stringify(op.summary)},
        mcp_description=${JSON.stringify(op.mcpDescription)},
        read_only=${op.readOnly ? 'True' : 'False'},
        destructive=${op.destructive ? 'True' : 'False'},
        idempotent=${op.idempotent ? 'True' : 'False'},
        input_schema=json.loads(${JSON.stringify(JSON.stringify(schema))}),
    ),`;
    });

    const typesPy = `# ${ctx.headerComment}
from __future__ import annotations

from dataclasses import dataclass
import json
from typing import NotRequired, Protocol, Required, TypedDict


@dataclass(frozen=True, slots=True)
class OperationMeta:
    id: str
    mcp_name: str
    cli_command: str
    title: str
    summary: str
    mcp_description: str
    read_only: bool
    destructive: bool
    idempotent: bool
    input_schema: dict[str, object]


${typedDicts.join('\n\n\n')}


class ${ctx.servicePascal}Handlers(Protocol):
${protocolMethods.join('\n')}


OPERATION_SPECS: tuple[OperationMeta, ...] = (
${specEntries.join('\n')}
)
`;

    const dispatchBranches = ctx.operations.map(
      (op, idx) =>
        `        ${idx === 0 ? 'if' : 'elif'} op_id == ${JSON.stringify(op.id)}:\n            return self._handlers.${op.snakeName}(payload)  # type: ignore[arg-type]`,
    );

    const registryPy = `# ${ctx.headerComment}
# Unified in-process command registry shared by both CLI and MCP (\`MCP / CLI -> API\`).
from __future__ import annotations

from .types import OPERATION_SPECS, OperationMeta, ${ctx.servicePascal}Handlers


class OperationRegistry:
    def __init__(self, handlers: ${ctx.servicePascal}Handlers) -> None:
        self._handlers = handlers
        self._by_mcp: dict[str, OperationMeta] = {op.mcp_name: op for op in OPERATION_SPECS}
        self._by_cli: dict[str, OperationMeta] = {op.cli_command: op for op in OPERATION_SPECS}

    def list(self) -> tuple[OperationMeta, ...]:
        return OPERATION_SPECS

    def find_by_mcp_name(self, name: str) -> OperationMeta | None:
        return self._by_mcp.get(name)

    def find_by_cli_command(self, command: str) -> OperationMeta | None:
        return self._by_cli.get(command)

    def invoke(self, op_id: str, payload: dict[str, object]) -> object:
${dispatchBranches.join('\n')}
        raise KeyError(f"Unknown operation: {op_id}")
`;

    const cliPy = `# ${ctx.headerComment}
from __future__ import annotations

import json
from .registry import OperationRegistry


def run_cli(argv: list[str], registry: OperationRegistry) -> dict[str, object]:
    positional: list[str] = []
    payload: dict[str, object] = {}
    i = 0
    while i < len(argv):
        tok = argv[i]
        if tok == "--input-json" and i + 1 < len(argv):
            payload.update(json.loads(argv[i + 1]))
            i += 2
            continue
        if tok.startswith("--"):
            if "=" in tok:
                k, v = tok[2:].split("=", 1)
                payload[k] = v
            else:
                payload[tok[2:]] = True
        else:
            positional.append(tok)
        i += 1
    op = registry.find_by_cli_command(" ".join(positional))
    if op is None:
        return {"ok": False, "error": f"Unknown command: {' '.join(positional)}"}
    return {"ok": True, "result": registry.invoke(op.id, payload)}
`;

    const mcpPy = `# ${ctx.headerComment}
# MCP registration targeting mcp_kit_py (in-process \`MCP / CLI -> API\`).
from __future__ import annotations

from mcp_kit_py import McpServer, ToolSpec
from .registry import OperationRegistry


def register_tools(server: McpServer, registry: OperationRegistry) -> McpServer:
    for op in registry.list():
        def _make_handler(op_id: str):
            return lambda args: registry.invoke(op_id, args)

        server.register_tool(
            ToolSpec(
                name=op.mcp_name,
                title=op.title,
                description=op.mcp_description,
                input_schema=op.input_schema,
                read_only=op.read_only,
                destructive=op.destructive,
                idempotent=op.idempotent,
            ),
            _make_handler(op.id),
        )
    return server
`;

    const clientMethods = ctx.operations.map(
      (op) => `    def ${op.snakeName}(self, payload: ${op.pascalName}Input) -> ${op.pascalName}Output:
        return self._transport.call(${JSON.stringify(op.mcpName)}, payload)  # type: ignore[return-value]`,
    );

    const clientImports = ctx.operations.flatMap((op) => [`${op.pascalName}Input`, `${op.pascalName}Output`]);

    const clientPy = `# ${ctx.headerComment}
from __future__ import annotations

from typing import Protocol
from .types import ${clientImports.join(', ')}


class McpClientTransport(Protocol):
    def call(self, tool_name: str, payload: object) -> object: ...


class ${ctx.servicePascal}Client:
    def __init__(self, transport: McpClientTransport) -> None:
        self._transport = transport

${clientMethods.join('\n\n')}
`;

    const pyproject = `[project]
name = ${JSON.stringify(ctx.pythonPackage)}
version = ${JSON.stringify(ctx.spec.service.version)}
requires-python = ">=3.11"
dependencies = ["mcp-kit-py>=0.1.0"]
`;

    const files: GeneratedFile[] = [
      { path: `${ctx.pythonPackage}/types.py`, content: typesPy, kind: 'models' },
      { path: `${ctx.pythonPackage}/registry.py`, content: registryPy, kind: 'kernel' },
      { path: `${ctx.pythonPackage}/cli.py`, content: cliPy, kind: 'provider' },
      { path: `${ctx.pythonPackage}/mcp_server.py`, content: mcpPy, kind: 'provider' },
      { path: `${ctx.pythonPackage}/client.py`, content: clientPy, kind: 'client' },
      { path: 'pyproject.toml', content: pyproject, kind: 'manifest' },
    ];

    return {
      targetId: this.targetId,
      contractId: ctx.spec.service.id,
      contractVersion: ctx.spec.service.version,
      files,
    };
  }
}

function renderSwiftType(schema: RawJsonSchema | undefined): string {
  if (!schema || typeof schema !== 'object') return 'JSONValue';
  if (schema.type === 'string') return 'String';
  if (schema.type === 'integer') return 'Int64';
  if (schema.type === 'number') return 'Double';
  if (schema.type === 'boolean') return 'Bool';
  if (schema.type === 'null') return 'JSONValue';
  if (schema.type === 'array') {
    return `[${renderSwiftType(schema.items)}]`;
  }
  if (schema.type === 'object') {
    return 'JSONObject';
  }
  return 'JSONValue';
}

function renderSwiftStruct(name: string, schema: RawJsonSchema): string {
  const props = schema.properties ?? {};
  const required = new Set(schema.required ?? []);
  const entries = Object.entries(props);
  if (entries.length === 0) {
    return `public struct ${name}: Codable, Sendable, Equatable {\n    public init() {}\n}`;
  }
  const fields: string[] = [];
  const initParams: string[] = [];
  const initAssigns: string[] = [];
  for (const [key, propSchema] of entries) {
    const swiftName = toCamelCase(key) || key;
    const baseType = renderSwiftType(propSchema);
    const isReq = required.has(key);
    const fieldType = isReq ? baseType : `${baseType}?`;
    fields.push(`    public let ${swiftName}: ${fieldType}`);
    initParams.push(`${swiftName}: ${fieldType}${isReq ? '' : ' = nil'}`);
    initAssigns.push(`        self.${swiftName} = ${swiftName}`);
  }
  const codingKeys = entries
    .map(([key]) => {
      const swiftName = toCamelCase(key) || key;
      return swiftName === key ? `        case ${swiftName}` : `        case ${swiftName} = ${JSON.stringify(key)}`;
    })
    .join('\n');

  return [
    `public struct ${name}: Codable, Sendable, Equatable {`,
    ...fields,
    '',
    `    public init(${initParams.join(', ')}) {`,
    ...initAssigns,
    '    }',
    '',
    '    private enum CodingKeys: String, CodingKey {',
    codingKeys,
    '    }',
    '}',
  ].join('\n');
}

function renderSwiftJSONValue(value: unknown): string {
  if (value === null || value === undefined) return '.null';
  if (typeof value === 'boolean') return `.bool(${value ? 'true' : 'false'})`;
  if (typeof value === 'number') {
    return Number.isInteger(value) ? `.int(${value})` : `.double(${value})`;
  }
  if (typeof value === 'string') return `.string(${JSON.stringify(value)})`;
  if (Array.isArray(value)) {
    return `.array([${value.map((item) => renderSwiftJSONValue(item)).join(', ')}])`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return '.object([:])';
    return `.object([${entries.map(([k, v]) => `${JSON.stringify(k)}: ${renderSwiftJSONValue(v)}`).join(', ')}])`;
  }
  return '.null';
}

function renderSwiftJSONObject(value: Record<string, unknown>): string {
  const entries = Object.entries(value);
  if (entries.length === 0) return '[:]';
  return `[${entries.map(([k, v]) => `${JSON.stringify(k)}: ${renderSwiftJSONValue(v)}`).join(', ')}]`;
}

class SwiftMcpEmitter implements McpServerTargetEmitter {
  readonly targetId: McpServerCodegenTarget = 'swift';

  emit(ctx: NormalizedSpecContext): GeneratedArtifactBundle {
    const mod = ctx.swiftPackage;

    const typeStructs = ctx.operations.flatMap((op) => [
      renderSwiftStruct(`${op.pascalName}Input`, op.inputSchema),
      renderSwiftStruct(`${op.pascalName}Output`, op.outputSchema),
    ]);

    const typesSwift = `// ${ctx.headerComment}
import Foundation
import MCPKit

${typeStructs.join('\n\n')}
`;

    const handlerMethods = ctx.operations.map(
      (op) => `    func ${op.camelName}(_ input: ${op.pascalName}Input, context: CommandContext<UserContext>) async throws -> ${op.pascalName}Output`,
    );

    const registrations = ctx.operations.map((op) => {
      const access = op.readOnly ? '.read' : op.destructive ? '.destructive' : '.write';
      const cliArray = `[${op.cliTokens.map((t) => JSON.stringify(t)).join(', ')}]`;
      return `    try registry.register(
        CommandSpec<${op.pascalName}Input, ${op.pascalName}Output, UserContext>(
            id: ${JSON.stringify(op.id)},
            mcpName: ${JSON.stringify(op.mcpName)},
            cliPath: ${cliArray},
            title: ${JSON.stringify(op.title)},
            description: ${JSON.stringify(op.mcpDescription)},
            access: ${access},
            idempotent: ${op.idempotent ? 'true' : 'false'},
            inputSchema: ${renderSwiftJSONObject(op.inputSchema as Record<string, unknown>)},
            outputSchema: ${renderSwiftJSONObject(op.outputSchema as Record<string, unknown>)}
        ) { input, context in
            try await handlers.${op.camelName}(input, context: context)
        }
    )`;
    });

    const registrySwift = `// ${ctx.headerComment}
import Foundation
import MCPKit

public protocol ${ctx.servicePascal}Handlers: Sendable {
    associatedtype UserContext: Sendable
${handlerMethods.join('\n')}
}

public func make${ctx.servicePascal}Registry<H: ${ctx.servicePascal}Handlers>(
    handlers: H,
    toolPrefix: String = ""
) throws -> CommandRegistry<H.UserContext> {
    let registry = CommandRegistry<H.UserContext>(toolPrefix: toolPrefix)
    typealias UserContext = H.UserContext
${registrations.join('\n')}
    try registry.verifyParity(strict: true)
    return registry
}
`;

    const cliSwift = `// ${ctx.headerComment}
import Foundation
import MCPKit

public enum ${ctx.servicePascal}CLI {
    public static func run<UserContext: Sendable>(
        registry: CommandRegistry<UserContext>,
        arguments: [String],
        userContext: UserContext,
        options: CLIOptions = CLIOptions()
    ) async -> CLIResult {
        await CLIDispatcher.dispatch(
            registry: registry,
            arguments: arguments,
            userContext: userContext,
            options: options
        )
    }
}
`;

    const mcpSwift = `// ${ctx.headerComment}
import Foundation
import MCPKit

public enum ${ctx.servicePascal}MCP {
    public static func makeServer<UserContext: Sendable>(
        registry: CommandRegistry<UserContext>,
        readOnly: Bool = false,
        auditWriter: (any AuditWriter)? = nil
    ) -> MCPServer<UserContext> {
        MCPServer(
            registry: registry,
            config: MCPServerConfig(
                name: ${JSON.stringify(ctx.spec.service.id)},
                version: ${JSON.stringify(ctx.spec.service.version)},
                readOnly: readOnly,
                auditWriter: auditWriter
            )
        )
    }
}
`;

    const clientMethods = ctx.operations.map(
      (op) => `    public func ${op.camelName}(_ input: ${op.pascalName}Input) async throws -> ${op.pascalName}Output {
        let raw = try await transport.call(toolName: ${JSON.stringify(op.mcpName)}, payload: try JSONValue.from(input))
        return try raw.decode(${op.pascalName}Output.self)
    }`,
    );

    const swiftExistentialTransport = `any ${ctx.servicePascal}ClientTransport`;
    const clientSwift = `// ${ctx.headerComment}
import Foundation
import MCPKit

public protocol ${ctx.servicePascal}ClientTransport: Sendable {
    func call(toolName: String, payload: JSONValue) async throws -> JSONValue
}

public struct ${ctx.servicePascal}Client: Sendable {
    private let transport: ${swiftExistentialTransport}

    public init(transport: ${swiftExistentialTransport}) {
        self.transport = transport
    }

${clientMethods.join('\n\n')}
}
`;

    const packageSwift = `// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: ${JSON.stringify(ctx.serviceSlug)},
    platforms: [.macOS(.v13)],
    products: [
        .library(name: ${JSON.stringify(mod)}, targets: [${JSON.stringify(mod)}]),
    ],
    dependencies: [
        .package(url: "https://github.com/Helms-AI/mcp-kit-swift.git", from: "0.1.0"),
    ],
    targets: [
        .target(
            name: ${JSON.stringify(mod)},
            dependencies: [.product(name: "MCPKit", package: "mcp-kit-swift")]
        ),
    ]
)
`;

    const files: GeneratedFile[] = [
      { path: `Sources/${mod}/Types.swift`, content: typesSwift, kind: 'models' },
      { path: `Sources/${mod}/Registry.swift`, content: registrySwift, kind: 'kernel' },
      { path: `Sources/${mod}/CLI.swift`, content: cliSwift, kind: 'provider' },
      { path: `Sources/${mod}/MCPServerAdapter.swift`, content: mcpSwift, kind: 'provider' },
      { path: `Sources/${mod}/Client.swift`, content: clientSwift, kind: 'client' },
      { path: 'Package.swift', content: packageSwift, kind: 'manifest' },
    ];

    return {
      targetId: this.targetId,
      contractId: ctx.spec.service.id,
      contractVersion: ctx.spec.service.version,
      files,
    };
  }
}

export class McpServerEmitterRegistry {
  private readonly emitters = new Map<McpServerCodegenTarget, McpServerTargetEmitter>();

  constructor(initial: readonly McpServerTargetEmitter[] = []) {
    for (const emitter of initial) {
      this.emitters.set(emitter.targetId, emitter);
    }
  }

  static createDefault(): McpServerEmitterRegistry {
    return new McpServerEmitterRegistry([
      new TsKitMcpEmitter(),
      new TsZeroDepMcpEmitter(),
      new GoMcpEmitter(),
      new PyMcpEmitter(),
      new SwiftMcpEmitter(),
    ]);
  }

  get(target: McpServerCodegenTarget): McpServerTargetEmitter | undefined {
    return this.emitters.get(target);
  }

  list(): McpServerCodegenTarget[] {
    return [...this.emitters.keys()];
  }
}

const DEFAULT_EMITTER_REGISTRY = McpServerEmitterRegistry.createDefault();

export function generateMcpServer(
  spec: OperationSpecV1,
  opts: McpServerCodegenOptions,
  registry: McpServerEmitterRegistry = DEFAULT_EMITTER_REGISTRY,
): GeneratedArtifactBundle {
  const validated = validateOperationSpec(spec);
  const emitter = registry.get(opts.target);
  if (!emitter) {
    throw new Error(`Unsupported MCP server codegen target "${String(opts.target)}" (available: ${registry.list().join(', ')})`);
  }
  const ctx = buildContext(validated, opts);
  return emitter.emit(ctx);
}

// ============================================================================
// Black-Box MCP Server Runtime TCK (`mcp-server-runtime@1`)
// ============================================================================

export interface McpTckJsonRpcRequest {
  readonly jsonrpc: '2.0';
  readonly id: number;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface McpTckJsonRpcResponse {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code: number; readonly message: string };
}

export interface McpTckCommandSpec {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

export interface McpTckCliResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly data?: unknown;
  readonly rawStdout?: string;
  readonly error?: string;
}

export interface McpTckSampleCall {
  readonly id: string;
  readonly mcpName: string;
  readonly input: Record<string, unknown>;
  readonly cliArgv?: readonly string[];
  readonly expectOk?: boolean;
}

export interface McpServerRuntimeTckOptions {
  readonly spec?: OperationSpecV1;
  readonly mcpCommand?: McpTckCommandSpec;
  readonly cliCommand?: McpTckCommandSpec;
  readonly mcpRpc?: (req: McpTckJsonRpcRequest) => Promise<McpTckJsonRpcResponse | null>;
  readonly cliInvoke?: (argv: readonly string[]) => Promise<McpTckCliResult>;
  readonly sampleCalls?: readonly McpTckSampleCall[];
  readonly requireReadOnlyMetadata?: boolean;
}

export interface McpServerRuntimeTckCheck {
  readonly id: string;
  readonly title: string;
  readonly ok: boolean;
  readonly details?: string;
}

export interface McpServerRuntimeTckReport {
  readonly ok: boolean;
  readonly contract: typeof MCP_SERVER_RUNTIME_TCK_CONTRACT;
  readonly passed: number;
  readonly failed: number;
  readonly total: number;
  readonly durationMs: number;
  readonly checks: readonly McpServerRuntimeTckCheck[];
}

interface McpTckToolDescriptor {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
  readonly annotations?: Record<string, unknown>;
  readonly _meta?: Record<string, unknown>;
}

function readToolReadOnlyFlag(tool: McpTckToolDescriptor): boolean | undefined {
  if (tool.inputSchema && typeof tool.inputSchema['x-mcp-read-only'] === 'boolean') {
    return tool.inputSchema['x-mcp-read-only'];
  }
  if (tool._meta && typeof tool._meta['x-mcp-read-only'] === 'boolean') {
    return tool._meta['x-mcp-read-only'];
  }
  if (tool.annotations && typeof tool.annotations.readOnlyHint === 'boolean') {
    return tool.annotations.readOnlyHint;
  }
  return undefined;
}

function extractMcpToolPayload(result: Record<string, unknown>): unknown {
  if (result.structuredContent !== undefined) {
    return result.structuredContent;
  }
  const content = result.content;
  if (Array.isArray(content) && content.length > 0 && isPlainRecord(content[0]) && typeof content[0].text === 'string') {
    try {
      return JSON.parse(content[0].text);
    } catch {
      return content[0].text;
    }
  }
  return result;
}

function createStdioMcpRpcSession(cmd: McpTckCommandSpec): {
  readonly call: (req: McpTckJsonRpcRequest) => Promise<McpTckJsonRpcResponse | null>;
  readonly close: () => void;
} {
  const child = spawn(cmd.command, [...(cmd.args ?? [])], {
    cwd: cmd.cwd ?? process.cwd(),
    env: cmd.env ?? process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
  });

  let stdoutBuf = '';
  const pending = new Map<
    number,
    { readonly resolve: (resp: McpTckJsonRpcResponse) => void; readonly reject: (err: Error) => void; readonly timer: NodeJS.Timeout }
  >();

  child.stdout.on('data', (chunk: Buffer) => {
    stdoutBuf += chunk.toString('utf8');
    let idx = stdoutBuf.indexOf('\n');
    while (idx !== -1) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (line) {
        try {
          const parsed = JSON.parse(line) as McpTckJsonRpcResponse;
          if (typeof parsed.id === 'number') {
            const waiter = pending.get(parsed.id);
            if (waiter) {
              pending.delete(parsed.id);
              clearTimeout(waiter.timer);
              waiter.resolve(parsed);
            }
          }
        } catch {
          // ignore non-JSON log lines
        }
      }
      idx = stdoutBuf.indexOf('\n');
    }
  });

  child.stderr.on('data', () => {
    // drain stderr
  });

  const failAll = (reason: string): void => {
    for (const [reqId, waiter] of pending.entries()) {
      pending.delete(reqId);
      clearTimeout(waiter.timer);
      waiter.reject(new Error(reason));
    }
  };

  child.on('error', (err: Error) => failAll(`MCP stdio process error: ${err.message}`));
  child.on('close', (code: number | null) => failAll(`MCP stdio process exited with code ${code}`));

  return {
    call(req: McpTckJsonRpcRequest): Promise<McpTckJsonRpcResponse | null> {
      return new Promise((resolve, reject) => {
        const timeoutMs = cmd.timeoutMs ?? 10_000;
        const timer = setTimeout(() => {
          pending.delete(req.id);
          reject(new Error(`MCP stdio call ${req.method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        pending.set(req.id, { resolve, reject, timer });
        child.stdin.write(`${JSON.stringify(req)}\n`, 'utf8');
      });
    },
    close(): void {
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    },
  };
}

function runCliSubprocess(cmd: McpTckCommandSpec, argv: readonly string[]): Promise<McpTckCliResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd.command, [...(cmd.args ?? []), ...argv], {
      cwd: cmd.cwd ?? process.cwd(),
      env: cmd.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });
    let stdout = '';
    let stderr = '';
    const timeoutMs = cmd.timeoutMs ?? 10_000;
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve({ ok: false, exitCode: 1, error: `CLI timed out after ${timeoutMs}ms` });
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err: Error) => {
      clearTimeout(timer);
      resolve({ ok: false, exitCode: 1, error: err.message });
    });
    child.on('close', (code: number | null) => {
      clearTimeout(timer);
      const trimmed = stdout.trim();
      let data: unknown;
      if (trimmed) {
        try {
          data = JSON.parse(trimmed);
        } catch {
          data = trimmed;
        }
      }
      resolve({
        ok: code === 0,
        exitCode: code ?? 1,
        data,
        rawStdout: stdout,
        ...(stderr.trim() ? { error: stderr.trim() } : {}),
      });
    });
  });
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(',')}]`;
  }
  if (isPlainRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export async function runMcpServerRuntimeTck(
  options: McpServerRuntimeTckOptions,
): Promise<McpServerRuntimeTckReport> {
  const started = performance.now();
  const checks: McpServerRuntimeTckCheck[] = [];
  const validatedSpec = options.spec ? validateOperationSpec(options.spec) : null;
  const normalizedOps = validatedSpec ? normalizeOperations(validatedSpec) : [];

  const stdioSession = options.mcpCommand ? createStdioMcpRpcSession(options.mcpCommand) : null;
  const sendRpc = options.mcpRpc ?? stdioSession?.call;
  if (!sendRpc) {
    throw new Error('runMcpServerRuntimeTck requires either mcpRpc or mcpCommand');
  }

  const runCli =
    options.cliInvoke ??
    (options.cliCommand ? (argv: readonly string[]) => runCliSubprocess(options.cliCommand!, argv) : undefined);

  let nextId = 1;
  const callRpc = async (method: string, params?: Record<string, unknown>): Promise<McpTckJsonRpcResponse | null> => {
    const id = nextId++;
    return sendRpc({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
  };

  try {
    // 1. initialize
    const initResp = await callRpc('initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'harness-spi-tck', version: '1.0.0' } });
    const initOk = Boolean(
      initResp?.result &&
        typeof initResp.result.protocolVersion === 'string' &&
        isPlainRecord(initResp.result.serverInfo) &&
        isPlainRecord(initResp.result.capabilities),
    );
    checks.push({
      id: 'mcp.initialize',
      title: 'JSON-RPC initialize handshake returns protocolVersion, capabilities, and serverInfo',
      ok: initOk,
      ...(initOk ? {} : { details: `Unexpected initialize response: ${JSON.stringify(initResp)}` }),
    });

    // 2. ping
    const pingResp = await callRpc('ping');
    const pingOk = Boolean(pingResp && !pingResp.error && isPlainRecord(pingResp.result));
    checks.push({
      id: 'mcp.ping',
      title: 'JSON-RPC ping succeeds',
      ok: pingOk,
      ...(pingOk ? {} : { details: `Unexpected ping response: ${JSON.stringify(pingResp)}` }),
    });

    // 3. tools/list
    const listResp = await callRpc('tools/list');
    const rawTools = listResp?.result && Array.isArray(listResp.result.tools) ? listResp.result.tools : [];
    const tools: McpTckToolDescriptor[] = rawTools.filter((t): t is McpTckToolDescriptor => isPlainRecord(t) && typeof t.name === 'string');

    const missingTools = normalizedOps
      .map((op) => op.mcpName)
      .filter((name) => !tools.some((t) => t.name === name));
    const listOk = Boolean(listResp && !listResp.error && tools.length > 0 && missingTools.length === 0);
    checks.push({
      id: 'mcp.tools-list',
      title: 'tools/list returns non-empty tool definitions covering the operation spec',
      ok: listOk,
      ...(listOk ? {} : { details: missingTools.length > 0 ? `Missing tools: ${missingTools.join(', ')}` : 'tools/list returned empty or error' }),
    });

    // 4. [WRITE] prefix & x-mcp-read-only invariants
    const requireReadOnlyMeta = options.requireReadOnlyMetadata ?? true;
    const writeViolations: string[] = [];
    const readOnlyMetaViolations: string[] = [];

    for (const tool of tools) {
      const specOp = normalizedOps.find((op) => op.mcpName === tool.name);
      const declaredReadOnly = readToolReadOnlyFlag(tool);
      const desc = typeof tool.description === 'string' ? tool.description.trim() : '';
      const hasWritePrefix = desc.startsWith('[WRITE]');

      if (requireReadOnlyMeta && declaredReadOnly === undefined) {
        readOnlyMetaViolations.push(`${tool.name}: missing x-mcp-read-only / readOnlyHint metadata`);
      }

      if (specOp && declaredReadOnly !== undefined && declaredReadOnly !== specOp.readOnly) {
        readOnlyMetaViolations.push(`${tool.name}: declared readOnly=${String(declaredReadOnly)} != spec readOnly=${String(specOp.readOnly)}`);
      }

      const effectiveReadOnly = specOp ? specOp.readOnly : declaredReadOnly;
      if (effectiveReadOnly === false && !hasWritePrefix) {
        writeViolations.push(`${tool.name}: mutating tool description must start with "[WRITE]"`);
      }
      if (effectiveReadOnly === true && hasWritePrefix) {
        writeViolations.push(`${tool.name}: read-only tool description must not start with "[WRITE]"`);
      }
    }

    checks.push({
      id: 'mcp.readonly-metadata-invariant',
      title: 'Every MCP tool exposes accurate x-mcp-read-only / readOnlyHint metadata',
      ok: readOnlyMetaViolations.length === 0,
      ...(readOnlyMetaViolations.length > 0 ? { details: readOnlyMetaViolations.join('; ') } : {}),
    });

    checks.push({
      id: 'mcp.write-prefix-invariant',
      title: 'Mutating MCP tools carry [WRITE] description prefix and read-only tools do not',
      ok: writeViolations.length === 0,
      ...(writeViolations.length > 0 ? { details: writeViolations.join('; ') } : {}),
    });

    // 5. tools/call & CLI <-> MCP parity
    for (const sample of options.sampleCalls ?? []) {
      const callResp = await callRpc('tools/call', { name: sample.mcpName, arguments: sample.input });
      const rpcSucceeded = Boolean(callResp && !callResp.error && isPlainRecord(callResp.result));
      const expectOk = sample.expectOk ?? true;
      const isErr = Boolean(callResp?.result?.isError);
      const callOk = rpcSucceeded && (expectOk ? !isErr : isErr);
      const mcpPayload = callResp?.result ? extractMcpToolPayload(callResp.result) : undefined;

      checks.push({
        id: `mcp.tools-call.${sample.id}`,
        title: `tools/call ${sample.mcpName} (${sample.id})`,
        ok: callOk,
        ...(callOk ? {} : { details: `Unexpected tools/call response: ${JSON.stringify(callResp)}` }),
      });

      if (runCli && sample.cliArgv) {
        const cliRes = await runCli(sample.cliArgv);
        const cliStatusOk = expectOk ? cliRes.ok : !cliRes.ok;
        const payloadMatches = cliStatusOk && stableJson(cliRes.data) === stableJson(mcpPayload);
        checks.push({
          id: `parity.cli-mcp.${sample.id}`,
          title: `CLI <-> MCP parity for ${sample.mcpName} (${sample.id})`,
          ok: payloadMatches,
          ...(payloadMatches
            ? {}
            : {
                details: `CLI(${JSON.stringify(cliRes.data)}) !== MCP(${JSON.stringify(mcpPayload)}) [cliOk=${String(cliRes.ok)}]`,
              }),
        });
      }
    }
  } finally {
    stdioSession?.close();
  }

  const passed = checks.filter((c) => c.ok).length;
  const failed = checks.length - passed;
  return {
    ok: failed === 0,
    contract: MCP_SERVER_RUNTIME_TCK_CONTRACT,
    passed,
    failed,
    total: checks.length,
    durationMs: Math.round((performance.now() - started) * 100) / 100,
    checks,
  };
}
