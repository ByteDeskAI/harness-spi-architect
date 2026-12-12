import type {
  ContractIR,
  ContractMetadataIR,
  IrClosedEnumModel,
  IrErrorSpec,
  IrEvent,
  IrModel,
  IrNamedStructModel,
  IrOpenEnumModel,
  IrOperation,
  IrPrimitiveKind,
  IrRecordField,
  IrTaggedUnionModel,
  IrTaggedUnionVariant,
  IrTckFixture,
  IrTckNegativeCheck,
  IrTckSuite,
  IrType,
} from './ir.mts';

export interface RawJsonSchema {
  readonly $ref?: string;
  readonly $defs?: Record<string, RawJsonSchema>;
  readonly title?: string;
  readonly description?: string;
  readonly type?: string | readonly string[];
  readonly enum?: readonly (string | number | boolean | null)[];
  readonly const?: string | number | boolean | null;
  readonly default?: unknown;
  readonly properties?: Record<string, RawJsonSchema>;
  readonly required?: readonly string[];
  readonly items?: RawJsonSchema;
  readonly additionalProperties?: boolean | RawJsonSchema;
  readonly oneOf?: readonly RawJsonSchema[];
  readonly anyOf?: readonly RawJsonSchema[];
  readonly discriminator?: { readonly propertyName: string; readonly mapping?: Record<string, string> };
  readonly deprecated?: boolean;
  readonly kind?: string;
  readonly enumKind?: string;
  readonly 'x-enumKind'?: string;
  readonly 'x-enum-kind'?: string;
  readonly 'x-open-enum'?: boolean;
  readonly [key: string]: unknown;
}

export interface RawOperationInput {
  readonly required?: boolean;
  readonly feature?: string;
  readonly summary?: string;
  readonly deprecated?: boolean;
  readonly deprecationMessage?: string;
  readonly errors?: readonly string[];
  readonly inputSchema?: RawJsonSchema;
  readonly outputSchema?: RawJsonSchema;
}

export interface RawEventInput {
  readonly type: string;
  readonly summary?: string;
  readonly deprecated?: boolean;
  readonly payload?: RawJsonSchema;
}

export interface RawErrorInput {
  readonly code: string;
  readonly summary?: string;
  readonly retryable?: boolean;
  readonly detailSchema?: RawJsonSchema;
}

export interface RawContractInput {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly summary: string;
  readonly cardinality?: string;
  readonly role?: string;
  readonly failMode?: string;
  readonly supportedTransports?: readonly string[];
  readonly features?: {
    readonly required?: readonly string[];
    readonly optional?: readonly string[];
  };
  readonly models?: Record<string, RawJsonSchema>;
  readonly $defs?: Record<string, RawJsonSchema>;
  readonly errors?: readonly RawErrorInput[];
  readonly operations: Record<string, RawOperationInput>;
  readonly events?: readonly RawEventInput[];
}

export interface RawTckInput {
  readonly summary: string;
  readonly requiredFeatures?: readonly string[];
  readonly fixtures?: ReadonlyArray<{
    readonly id: string;
    readonly title?: string;
    readonly op: string;
    readonly whenFeature?: string;
    readonly params: Record<string, unknown>;
    readonly expectOk?: boolean;
    readonly result?: unknown;
    readonly error?: { readonly code: string; readonly message?: string };
  }>;
  readonly negative?: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly op: string;
    readonly whenFeature?: string;
    readonly optional?: boolean;
    readonly params?: Record<string, unknown>;
    readonly expectErrorCode: string;
  }>;
}

export function toPascalCase(input: string): string {
  const cleaned = input.replace(/[^a-zA-Z0-9]+/g, ' ').trim();
  if (!cleaned) return 'Unnamed';
  return cleaned
    .split(/\s+/)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

export function toCamelCase(input: string): string {
  const pascal = toPascalCase(input);
  return pascal.charAt(0).toLowerCase() + pascal.slice(1);
}

export function contractIdToPascal(contractId: string): string {
  const atIdx = contractId.lastIndexOf('@');
  if (atIdx === -1) return toPascalCase(contractId);
  const base = contractId.slice(0, atIdx).replace(/^@/, '');
  const epoch = contractId.slice(atIdx + 1).replace(/\./g, '');
  return `${toPascalCase(base)}V${epoch}`;
}

export function contractIdToSlug(contractId: string): string {
  return contractId.replace(/\//g, '__');
}

function extractRefName(ref: string): string {
  if (ref.startsWith('#/models/')) return ref.slice('#/models/'.length);
  if (ref.startsWith('#/$defs/')) return ref.slice('#/$defs/'.length);
  if (ref.startsWith('#/definitions/')) return ref.slice('#/definitions/'.length);
  return ref;
}

function isOpenEnum(schema: RawJsonSchema): boolean {
  return (
    schema.kind === 'open-enum' ||
    schema.enumKind === 'open' ||
    schema['x-enumKind'] === 'open' ||
    schema['x-enum-kind'] === 'open' ||
    schema['x-open-enum'] === true
  );
}

function mapPrimitiveName(raw: string): IrPrimitiveKind {
  switch (raw) {
    case 'string':
    case 'number':
    case 'integer':
    case 'boolean':
    case 'null':
      return raw;
    default:
      return 'unknown';
  }
}

class NormalizerContext {
  readonly contractPascal: string;
  readonly rawModels: Record<string, RawJsonSchema>;
  readonly modelsByName = new Map<string, IrModel>();
  readonly diagnostics: string[] = [];

  constructor(contractPascal: string, rawModels: Record<string, RawJsonSchema>) {
    this.contractPascal = contractPascal;
    this.rawModels = rawModels;
  }

  registerExplicitModels(): void {
    for (const [name, schema] of Object.entries(this.rawModels)) {
      const modelName = toPascalCase(name);
      if (Array.isArray(schema.enum) && schema.enum.length > 0) {
        const stringVals = schema.enum.map((v) => String(v));
        if (isOpenEnum(schema)) {
          const model: IrOpenEnumModel = {
            kind: 'open-enum',
            name: modelName,
            description: schema.description,
            values: stringVals,
            deprecated: schema.deprecated,
          };
          this.modelsByName.set(modelName, model);
        } else {
          const model: IrClosedEnumModel = {
            kind: 'closed-enum',
            name: modelName,
            description: schema.description,
            values: stringVals,
            deprecated: schema.deprecated,
          };
          this.modelsByName.set(modelName, model);
        }
        continue;
      }

      if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0 && schema.discriminator?.propertyName) {
        const variants: IrTaggedUnionVariant[] = [];
        for (const branch of schema.oneOf) {
          const discName = schema.discriminator.propertyName;
          const tagProp = branch.properties?.[discName];
          const tagVal =
            typeof tagProp?.const === 'string'
              ? tagProp.const
              : Array.isArray(tagProp?.enum) && typeof tagProp.enum[0] === 'string'
                ? tagProp.enum[0]
                : 'variant';
          variants.push({
            tagValue: tagVal,
            type: this.normalizeType(branch, `${modelName}${toPascalCase(tagVal)}`),
          });
        }
        const unionModel: IrTaggedUnionModel = {
          kind: 'tagged-union',
          name: modelName,
          description: schema.description,
          discriminator: schema.discriminator.propertyName,
          variants,
          deprecated: schema.deprecated,
        };
        this.modelsByName.set(modelName, unionModel);
        continue;
      }

      if (schema.type === 'object' || schema.properties !== undefined || schema.kind === 'struct') {
        const fields = this.normalizeStructFields(schema, modelName);
        let addProps: boolean | IrType | undefined;
        if (schema.additionalProperties === true) addProps = true;
        else if (schema.additionalProperties === false) addProps = false;
        else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
          addProps = this.normalizeType(schema.additionalProperties, `${modelName}Value`);
        }
        const structModel: IrNamedStructModel = {
          kind: 'named-struct',
          name: modelName,
          description: schema.description,
          fields,
          additionalProperties: addProps,
          deprecated: schema.deprecated,
        };
        this.modelsByName.set(modelName, structModel);
        continue;
      }

      this.diagnostics.push(`Model "${name}" could not be mapped to a named struct/enum/union; treating references inline.`);
    }
  }

  normalizeStructFields(schema: RawJsonSchema, ownerHint: string): IrRecordField[] {
    const requiredSet = new Set(schema.required ?? []);
    const fields: IrRecordField[] = [];
    for (const [propName, propSchema] of Object.entries(schema.properties ?? {})) {
      const hint = `${ownerHint}${toPascalCase(propName)}`;
      const fieldType = this.normalizeType(propSchema, hint);
      fields.push({
        name: propName,
        type: fieldType,
        required: requiredSet.has(propName),
        description: propSchema.description,
        deprecated: propSchema.deprecated,
        defaultValue: propSchema.default,
      });
    }
    return fields;
  }

  normalizeNamedSchema(
    schema: RawJsonSchema | undefined,
    preferredName: string,
  ): { readonly type: IrType; readonly modelName?: string } {
    if (!schema) {
      return { type: { kind: 'primitive', primitive: 'unknown' } };
    }
    if (typeof schema.$ref === 'string') {
      const refName = toPascalCase(extractRefName(schema.$ref));
      return { type: { kind: 'ref', name: refName }, modelName: refName };
    }
    if (
      (schema.type === 'object' || schema.properties !== undefined) &&
      schema.properties !== undefined &&
      Object.keys(schema.properties).length > 0
    ) {
      const targetName = schema.title ? toPascalCase(schema.title) : preferredName;
      if (!this.modelsByName.has(targetName)) {
        const fields = this.normalizeStructFields(schema, targetName);
        let addProps: boolean | IrType | undefined;
        if (schema.additionalProperties === true) addProps = true;
        else if (schema.additionalProperties === false) addProps = false;
        else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
          addProps = this.normalizeType(schema.additionalProperties, `${targetName}Value`);
        }
        this.modelsByName.set(targetName, {
          kind: 'named-struct',
          name: targetName,
          description: schema.description,
          fields,
          additionalProperties: addProps,
          deprecated: schema.deprecated,
          synthetic: true,
        });
      }
      return { type: { kind: 'ref', name: targetName }, modelName: targetName };
    }
    return { type: this.normalizeType(schema, preferredName) };
  }

  normalizeType(schema: RawJsonSchema | undefined, hintName: string): IrType {
    if (!schema || typeof schema !== 'object') {
      return { kind: 'primitive', primitive: 'unknown' };
    }

    if (typeof schema.$ref === 'string') {
      const refName = toPascalCase(extractRefName(schema.$ref));
      if (!this.modelsByName.has(refName) && !this.rawModels[extractRefName(schema.$ref)]) {
        this.diagnostics.push(`Unresolved $ref "${schema.$ref}" in ${hintName}`);
      }
      return { kind: 'ref', name: refName };
    }

    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
      if (schema.title) {
        const refName = toPascalCase(schema.title);
        if (this.modelsByName.has(refName)) {
          return { kind: 'ref', name: refName };
        }
      }
      return {
        kind: 'inline-enum',
        open: isOpenEnum(schema),
        values: schema.enum.map((v) => String(v)),
      };
    }

    if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
      const nonNull = schema.oneOf.filter((b) => b.type !== 'null');
      const hasNull = schema.oneOf.some((b) => b.type === 'null');
      if (hasNull && nonNull.length === 1) {
        return { kind: 'nullable', innerType: this.normalizeType(nonNull[0], hintName) };
      }
      return {
        kind: 'union',
        variants: schema.oneOf.map((b, i) => this.normalizeType(b, `${hintName}Branch${i + 1}`)),
      };
    }

    if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
      const nonNull = schema.anyOf.filter((b) => b.type !== 'null');
      const hasNull = schema.anyOf.some((b) => b.type === 'null');
      if (hasNull && nonNull.length === 1) {
        return { kind: 'nullable', innerType: this.normalizeType(nonNull[0], hintName) };
      }
      return {
        kind: 'union',
        variants: schema.anyOf.map((b, i) => this.normalizeType(b, `${hintName}Branch${i + 1}`)),
      };
    }

    if (Array.isArray(schema.type)) {
      const hasNull = schema.type.includes('null');
      const nonNullTypes = schema.type.filter((t) => t !== 'null');
      if (hasNull && nonNullTypes.length === 1) {
        const singleSchema: RawJsonSchema = { ...schema, type: nonNullTypes[0] };
        return { kind: 'nullable', innerType: this.normalizeType(singleSchema, hintName) };
      }
      return {
        kind: 'union',
        variants: schema.type.map((t) => this.normalizeType({ ...schema, type: t }, hintName)),
      };
    }

    if (schema.type === 'array') {
      return {
        kind: 'list',
        elementType: this.normalizeType(schema.items, `${hintName}Item`),
      };
    }

    if (schema.type === 'object' || schema.properties !== undefined) {
      const props = schema.properties;
      const propKeys = props ? Object.keys(props) : [];
      if (props !== undefined && propKeys.length === 0 && schema.additionalProperties === undefined) {
        // Explicit empty object `{ type: 'object', properties: {} }`
        return { kind: 'inline-struct', fields: [] };
      }
      if (propKeys.length === 0 && schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        return {
          kind: 'map',
          valueType: this.normalizeType(schema.additionalProperties, `${hintName}Value`),
        };
      }
      if (propKeys.length === 0 && (schema.additionalProperties === true || schema.additionalProperties === undefined)) {
        return {
          kind: 'map',
          valueType: { kind: 'primitive', primitive: 'unknown' },
        };
      }
      // Nested object with concrete properties -> promote to named struct model for polyglot safety
      const nestedName = schema.title ? toPascalCase(schema.title) : hintName;
      if (!this.modelsByName.has(nestedName)) {
        const fields = this.normalizeStructFields(schema, nestedName);
        let addProps: boolean | IrType | undefined;
        if (schema.additionalProperties === true) addProps = true;
        else if (schema.additionalProperties === false) addProps = false;
        else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
          addProps = this.normalizeType(schema.additionalProperties, `${nestedName}Value`);
        }
        this.modelsByName.set(nestedName, {
          kind: 'named-struct',
          name: nestedName,
          description: schema.description,
          fields,
          additionalProperties: addProps,
          deprecated: schema.deprecated,
          synthetic: true,
        });
      }
      return { kind: 'ref', name: nestedName };
    }

    if (typeof schema.type === 'string') {
      return { kind: 'primitive', primitive: mapPrimitiveName(schema.type) };
    }

    return { kind: 'primitive', primitive: 'unknown' };
  }
}

function collectModelDependencies(type: IrType, deps: Set<string>): void {
  switch (type.kind) {
    case 'ref':
      deps.add(type.name);
      return;
    case 'list':
      collectModelDependencies(type.elementType, deps);
      return;
    case 'map':
      collectModelDependencies(type.valueType, deps);
      return;
    case 'nullable':
      collectModelDependencies(type.innerType, deps);
      return;
    case 'union':
      for (const v of type.variants) collectModelDependencies(v, deps);
      return;
    case 'inline-struct':
      for (const f of type.fields) collectModelDependencies(f.type, deps);
      if (type.additionalProperties && typeof type.additionalProperties === 'object') {
        collectModelDependencies(type.additionalProperties, deps);
      }
      return;
    case 'primitive':
    case 'inline-enum':
      return;
  }
}

function topoSortModels(models: readonly IrModel[]): IrModel[] {
  const byName = new Map<string, IrModel>(models.map((m) => [m.name, m]));
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const sorted: IrModel[] = [];

  const visit = (name: string): void => {
    if (visited.has(name) || visiting.has(name)) return;
    const model = byName.get(name);
    if (!model) return;
    visiting.add(name);
    const deps = new Set<string>();
    if (model.kind === 'named-struct') {
      for (const f of model.fields) collectModelDependencies(f.type, deps);
      if (model.additionalProperties && typeof model.additionalProperties === 'object') {
        collectModelDependencies(model.additionalProperties, deps);
      }
    } else if (model.kind === 'tagged-union') {
      for (const v of model.variants) collectModelDependencies(v.type, deps);
    }
    for (const dep of deps) {
      if (dep !== name) visit(dep);
    }
    visiting.delete(name);
    visited.add(name);
    sorted.push(model);
  };

  for (const m of models) visit(m.name);
  return sorted;
}

export function normalizeContractToIR(
  contract: RawContractInput,
  tck: RawTckInput | null = null,
): ContractIR {
  const contractPascal = contractIdToPascal(contract.id);
  const rawModels: Record<string, RawJsonSchema> = {
    ...(contract.$defs ?? {}),
    ...(contract.models ?? {}),
  };
  const ctx = new NormalizerContext(contractPascal, rawModels);
  ctx.registerExplicitModels();

  const operations: IrOperation[] = [];
  for (const [opName, opSpec] of Object.entries(contract.operations)) {
    const opPascal = toPascalCase(opName);
    const opCamel = toCamelCase(opName);
    const paramsNorm = ctx.normalizeNamedSchema(opSpec.inputSchema, `${contractPascal}${opPascal}Params`);
    const resultNorm = ctx.normalizeNamedSchema(opSpec.outputSchema, `${contractPascal}${opPascal}Result`);
    operations.push({
      name: opName,
      pascalName: opPascal,
      camelName: opCamel,
      required: Boolean(opSpec.required),
      feature: opSpec.feature,
      summary: opSpec.summary,
      deprecated: opSpec.deprecated,
      deprecationMessage: opSpec.deprecationMessage,
      errors: [...(opSpec.errors ?? [])],
      paramsType: paramsNorm.type,
      resultType: resultNorm.type,
      paramsModelName: paramsNorm.modelName,
      resultModelName: resultNorm.modelName,
    });
  }

  const events: IrEvent[] = [];
  for (const ev of contract.events ?? []) {
    const evPascal = toPascalCase(ev.type);
    const payloadNorm = ev.payload
      ? ctx.normalizeNamedSchema(ev.payload, `${contractPascal}${evPascal}Event`)
      : { type: { kind: 'map', valueType: { kind: 'primitive', primitive: 'unknown' } } as IrType };
    events.push({
      type: ev.type,
      pascalName: evPascal,
      summary: ev.summary,
      deprecated: ev.deprecated,
      payloadType: payloadNorm.type,
    });
  }

  const errors: IrErrorSpec[] = [];
  for (const err of contract.errors ?? []) {
    const detailNorm = err.detailSchema
      ? ctx.normalizeNamedSchema(err.detailSchema, `${contractPascal}${toPascalCase(err.code)}Detail`)
      : undefined;
    errors.push({
      code: err.code,
      summary: err.summary,
      retryable: Boolean(err.retryable),
      detailType: detailNorm?.type,
    });
  }

  let irTck: IrTckSuite | undefined;
  if (tck) {
    const fixtures: IrTckFixture[] = (tck.fixtures ?? []).map((f) => ({
      id: f.id,
      title: f.title,
      op: f.op,
      whenFeature: f.whenFeature,
      params: f.params,
      expectOk: f.expectOk !== false,
      result: f.result,
      errorCode: f.error?.code,
      errorMessage: f.error?.message,
    }));
    const negative: IrTckNegativeCheck[] = (tck.negative ?? []).map((n) => ({
      id: n.id,
      title: n.title,
      op: n.op,
      whenFeature: n.whenFeature,
      optional: n.optional,
      params: n.params ?? {},
      expectErrorCode: n.expectErrorCode,
    }));
    irTck = {
      summary: tck.summary,
      requiredFeatures: [...(tck.requiredFeatures ?? [])],
      fixtures,
      negative,
    };
  }

  const meta: ContractMetadataIR = {
    id: contract.id,
    slug: contractIdToSlug(contract.id),
    pascalName: contractPascal,
    name: contract.name,
    version: contract.version,
    summary: contract.summary,
    role: contract.cardinality ?? contract.role ?? 'singleton',
    failMode: contract.failMode ?? 'fail-open',
    featuresRequired: [...(contract.features?.required ?? [])],
    featuresOptional: [...(contract.features?.optional ?? [])],
    supportedTransports: [...(contract.supportedTransports ?? [])],
  };

  return {
    irVersion: '1.0',
    contract: meta,
    models: topoSortModels([...ctx.modelsByName.values()]),
    operations,
    events,
    errors,
    tck: irTck,
    diagnostics: ctx.diagnostics,
  };
}
