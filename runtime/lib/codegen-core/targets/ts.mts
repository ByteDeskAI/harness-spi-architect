import { visitIrType } from '../ir.mts';
import type {
  ContractIR,
  IrClosedEnumModel,
  IrInlineEnumType,
  IrInlineStructType,
  IrListType,
  IrMapType,
  IrModel,
  IrNamedStructModel,
  IrNullableType,
  IrOpenEnumModel,
  IrPrimitiveType,
  IrRecordField,
  IrRefType,
  IrTaggedUnionModel,
  IrType,
  IrTypeVisitor,
  IrUnionType,
} from '../ir.mts';
import { toCamelCase } from '../normalizer.mts';
import type {
  CodegenOptions,
  EmitterContext,
  GeneratedArtifactBundle,
  GeneratedFile,
  LanguageTarget,
} from '../target.mts';

function formatPropKey(name: string): string {
  return /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name) ? name : JSON.stringify(name);
}

function escapeSingleQuote(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

class TsTypeRenderer implements IrTypeVisitor<string> {
  visitPrimitive(type: IrPrimitiveType): string {
    switch (type.primitive) {
      case 'string':
        return 'string';
      case 'number':
      case 'integer':
        return 'number';
      case 'boolean':
        return 'boolean';
      case 'null':
        return 'null';
      case 'unknown':
        return 'unknown';
    }
  }

  visitRef(type: IrRefType): string {
    return type.name;
  }

  visitList(type: IrListType): string {
    const inner = visitIrType(type.elementType, this);
    const wrapped = type.elementType.kind === 'union' || type.elementType.kind === 'nullable' || type.elementType.kind === 'inline-enum'
      ? `(${inner})`
      : inner;
    return `${wrapped}[]`;
  }

  visitMap(type: IrMapType): string {
    return `Record<string, ${visitIrType(type.valueType, this)}>`;
  }

  visitNullable(type: IrNullableType): string {
    return `${visitIrType(type.innerType, this)} | null`;
  }

  visitUnion(type: IrUnionType): string {
    return type.variants.map((v) => visitIrType(v, this)).join(' | ');
  }

  visitInlineStruct(type: IrInlineStructType): string {
    if (type.fields.length === 0 && type.additionalProperties === undefined) {
      return 'Record<string, never>';
    }
    const parts = type.fields.map((f) => {
      const opt = f.required ? '' : '?';
      return `readonly ${formatPropKey(f.name)}${opt}: ${visitIrType(f.type, this)}`;
    });
    if (type.additionalProperties === true) {
      parts.push('readonly [key: string]: unknown');
    } else if (type.additionalProperties && typeof type.additionalProperties === 'object') {
      parts.push(`readonly [key: string]: ${visitIrType(type.additionalProperties, this)}`);
    }
    return `{ ${parts.join('; ')} }`;
  }

  visitInlineEnum(type: IrInlineEnumType): string {
    const literals = type.values.map((v) => `'${escapeSingleQuote(v)}'`);
    if (type.open) {
      literals.push('(string & {})');
    }
    return literals.join(' | ');
  }
}

const TS_TYPE_RENDERER = new TsTypeRenderer();

export function renderTsType(type: IrType): string {
  return visitIrType(type, TS_TYPE_RENDERER);
}

function renderFieldValidator(expr: string, type: IrType, pathExpr: string, indent: string): string[] {
  const lines: string[] = [];
  switch (type.kind) {
    case 'primitive': {
      switch (type.primitive) {
        case 'string':
          lines.push(`${indent}if (typeof ${expr} !== 'string') errors.push(\`\${${pathExpr}}: expected string\`);`);
          break;
        case 'number':
          lines.push(`${indent}if (typeof ${expr} !== 'number' || !Number.isFinite(${expr})) errors.push(\`\${${pathExpr}}: expected number\`);`);
          break;
        case 'integer':
          lines.push(`${indent}if (typeof ${expr} !== 'number' || !Number.isInteger(${expr})) errors.push(\`\${${pathExpr}}: expected integer\`);`);
          break;
        case 'boolean':
          lines.push(`${indent}if (typeof ${expr} !== 'boolean') errors.push(\`\${${pathExpr}}: expected boolean\`);`);
          break;
        case 'null':
          lines.push(`${indent}if (${expr} !== null) errors.push(\`\${${pathExpr}}: expected null\`);`);
          break;
        case 'unknown':
          break;
      }
      return lines;
    }
    case 'ref':
      lines.push(`${indent}errors.push(...validate${type.name}(${expr}, ${pathExpr}));`);
      return lines;
    case 'list':
      lines.push(`${indent}if (!Array.isArray(${expr})) {`);
      lines.push(`${indent}  errors.push(\`\${${pathExpr}}: expected array\`);`);
      lines.push(`${indent}} else {`);
      lines.push(`${indent}  for (let i = 0; i < ${expr}.length; i += 1) {`);
      lines.push(...renderFieldValidator(`${expr}[i]`, type.elementType, `\`\${${pathExpr}}[\${i}]\``, `${indent}    `));
      lines.push(`${indent}  }`);
      lines.push(`${indent}}`);
      return lines;
    case 'map':
      lines.push(`${indent}if (!isPlainObject(${expr})) {`);
      lines.push(`${indent}  errors.push(\`\${${pathExpr}}: expected object map\`);`);
      lines.push(`${indent}} else {`);
      lines.push(`${indent}  for (const [k, v] of Object.entries(${expr})) {`);
      lines.push(...renderFieldValidator('v', type.valueType, `\`\${${pathExpr}}.\${k}\``, `${indent}    `));
      lines.push(`${indent}  }`);
      lines.push(`${indent}}`);
      return lines;
    case 'nullable':
      lines.push(`${indent}if (${expr} !== null) {`);
      lines.push(...renderFieldValidator(expr, type.innerType, pathExpr, `${indent}  `));
      lines.push(`${indent}}`);
      return lines;
    case 'inline-enum':
      if (type.open) {
        lines.push(`${indent}if (typeof ${expr} !== 'string') errors.push(\`\${${pathExpr}}: expected string\`);`);
      } else {
        const vals = type.values.map((v) => `'${escapeSingleQuote(v)}'`).join(', ');
        lines.push(`${indent}if (![${vals}].includes(String(${expr})) || typeof ${expr} !== 'string') {`);
        lines.push(`${indent}  errors.push(\`\${${pathExpr}}: expected one of [${vals}]\`);`);
        lines.push(`${indent}}`);
      }
      return lines;
    case 'union':
    case 'inline-struct':
      return lines;
  }
}

export class TypeScriptTarget implements LanguageTarget {
  readonly id = 'ts';
  readonly displayName = 'TypeScript (ESM strict .mts)';
  readonly fileExtension = '.mts';

  mapPrimitive(type: IrPrimitiveType): string {
    return TS_TYPE_RENDERER.visitPrimitive(type);
  }

  emitStruct(model: IrNamedStructModel, ctx: EmitterContext): string {
    const lines: string[] = [];
    if (model.description) {
      lines.push(`/** ${model.description} */`);
    }
    lines.push(`export interface ${model.name} {`);
    for (const f of model.fields) {
      lines.push(...this.emitStructField(f, ctx));
    }
    if (model.additionalProperties === true) {
      lines.push('  readonly [key: string]: unknown;');
    } else if (model.additionalProperties && typeof model.additionalProperties === 'object') {
      lines.push(`  readonly [key: string]: ${ctx.renderType(model.additionalProperties)};`);
    }
    lines.push('}');
    return lines.join('\n');
  }

  private emitStructField(field: IrRecordField, ctx: EmitterContext): string[] {
    const lines: string[] = [];
    if (field.description || field.deprecated) {
      const notes = [field.deprecated ? '@deprecated' : '', field.description ?? ''].filter(Boolean).join(' ');
      lines.push(`  /** ${notes} */`);
    }
    const opt = field.required ? '' : '?';
    lines.push(`  readonly ${formatPropKey(field.name)}${opt}: ${ctx.renderType(field.type)};`);
    return lines;
  }

  emitClosedEnum(model: IrClosedEnumModel): string {
    const lines: string[] = [];
    if (model.description) lines.push(`/** ${model.description} */`);
    const literals = model.values.map((v) => `'${escapeSingleQuote(v)}'`).join(' | ');
    const arrLiterals = model.values.map((v) => `'${escapeSingleQuote(v)}'`).join(', ');
    lines.push(`export type ${model.name} = ${literals};`);
    lines.push(`export const ${toCamelCase(model.name).toUpperCase()}_VALUES: readonly ${model.name}[] = [${arrLiterals}];`);
    return lines.join('\n');
  }

  emitOpenEnum(model: IrOpenEnumModel): string {
    const lines: string[] = [];
    if (model.description) lines.push(`/** ${model.description} */`);
    const literals = model.values.map((v) => `'${escapeSingleQuote(v)}'`).join(' | ');
    const arrLiterals = model.values.map((v) => `'${escapeSingleQuote(v)}'`).join(', ');
    lines.push(`export type ${model.name} = ${literals} | (string & {});`);
    lines.push(`export const KNOWN_${toCamelCase(model.name).toUpperCase()}_VALUES: readonly string[] = [${arrLiterals}];`);
    return lines.join('\n');
  }

  emitTaggedUnion(model: IrTaggedUnionModel, ctx: EmitterContext): string {
    const lines: string[] = [];
    if (model.description) lines.push(`/** ${model.description} */`);
    const variants = model.variants.map((v) => ctx.renderType(v.type)).join(' | ');
    lines.push(`export type ${model.name} = ${variants};`);
    return lines.join('\n');
  }

  emitValidator(model: IrModel): string {
    const lines: string[] = [];
    if (model.kind === 'closed-enum') {
      const vals = model.values.map((v) => `'${escapeSingleQuote(v)}'`).join(', ');
      lines.push(`export function validate${model.name}(value: unknown, path = '$'): string[] {`);
      lines.push(`  if (typeof value !== 'string' || ![${vals}].includes(value)) {`);
      lines.push(`    return [\`\${path}: expected one of [${vals}]\`];`);
      lines.push('  }');
      lines.push('  return [];');
      lines.push('}');
      lines.push(`export function is${model.name}(value: unknown): value is ${model.name} {`);
      lines.push(`  return validate${model.name}(value).length === 0;`);
      lines.push('}');
      return lines.join('\n');
    }
    if (model.kind === 'open-enum') {
      lines.push(`export function validate${model.name}(value: unknown, path = '$'): string[] {`);
      lines.push(`  if (typeof value !== 'string') return [\`\${path}: expected string\`];`);
      lines.push('  return [];');
      lines.push('}');
      lines.push(`export function is${model.name}(value: unknown): value is ${model.name} {`);
      lines.push(`  return typeof value === 'string';`);
      lines.push('}');
      return lines.join('\n');
    }
    if (model.kind === 'tagged-union') {
      lines.push(`export function validate${model.name}(value: unknown, path = '$'): string[] {`);
      lines.push(`  if (!isPlainObject(value)) return [\`\${path}: expected object\`];`);
      lines.push('  return [];');
      lines.push('}');
      lines.push(`export function is${model.name}(value: unknown): value is ${model.name} {`);
      lines.push(`  return validate${model.name}(value).length === 0;`);
      lines.push('}');
      return lines.join('\n');
    }

    lines.push(`export function validate${model.name}(value: unknown, path = '$'): string[] {`);
    lines.push(`  if (!isPlainObject(value)) return [\`\${path}: expected object\`];`);
    lines.push('  const errors: string[] = [];');
    for (const f of model.fields) {
      const propKey = JSON.stringify(f.name);
      if (f.required) {
        lines.push(`  if (!Object.prototype.hasOwnProperty.call(value, ${propKey}) || value[${propKey}] === undefined) {`);
        lines.push(`    errors.push(\`\${path}: missing required property ${f.name}\`);`);
        lines.push('  } else {');
        lines.push(...renderFieldValidator(`value[${propKey}]`, f.type, `\`\${path}.${f.name}\``, '    '));
        lines.push('  }');
      } else {
        lines.push(`  if (Object.prototype.hasOwnProperty.call(value, ${propKey}) && value[${propKey}] !== undefined) {`);
        lines.push(...renderFieldValidator(`value[${propKey}]`, f.type, `\`\${path}.${f.name}\``, '    '));
        lines.push('  }');
      }
    }
    if (model.additionalProperties && typeof model.additionalProperties === 'object') {
      const known = model.fields.map((f) => JSON.stringify(f.name)).join(', ');
      lines.push(`  const knownKeys = new Set<string>([${known}]);`);
      lines.push('  for (const [k, v] of Object.entries(value)) {');
      lines.push('    if (knownKeys.has(k)) continue;');
      lines.push(...renderFieldValidator('v', model.additionalProperties, '`${path}.${k}`', '    '));
      lines.push('  }');
    }
    lines.push('  return errors;');
    lines.push('}');
    lines.push(`export function is${model.name}(value: unknown): value is ${model.name} {`);
    lines.push(`  return validate${model.name}(value).length === 0;`);
    lines.push('}');
    return lines.join('\n');
  }

  emitModelsFile(ir: ContractIR, ctx: EmitterContext): string {
    const header = ctx.options.headerComment ?? `// Auto-generated strict TypeScript models for ${ir.contract.id} (v${ir.contract.version}).`;
    const parts: string[] = [header, ''];

    for (const model of ir.models) {
      if (model.kind === 'named-struct') parts.push(this.emitStruct(model, ctx), '');
      else if (model.kind === 'closed-enum') parts.push(this.emitClosedEnum(model), '');
      else if (model.kind === 'open-enum') parts.push(this.emitOpenEnum(model), '');
      else if (model.kind === 'tagged-union') parts.push(this.emitTaggedUnion(model, ctx), '');
    }

    const p = ir.contract.pascalName;
    parts.push(`export interface ${p}OperationMap {`);
    for (const op of ir.operations) {
      parts.push(`  readonly ${formatPropKey(op.name)}: {`);
      parts.push(`    readonly params: ${ctx.renderType(op.paramsType)};`);
      parts.push(`    readonly result: ${ctx.renderType(op.resultType)};`);
      parts.push('  };');
    }
    parts.push('}');
    parts.push('');
    parts.push(`export type ${p}OperationName = Extract<keyof ${p}OperationMap, string>;`);
    parts.push('');
    parts.push(`export interface ${p}EventMap {`);
    for (const ev of ir.events) {
      parts.push(`  readonly ${formatPropKey(ev.type)}: ${ctx.renderType(ev.payloadType)};`);
    }
    parts.push('}');
    parts.push('');
    if (ir.errors.length > 0) {
      const codes = ir.errors.map((e) => `'${escapeSingleQuote(e.code)}'`).join(' | ');
      parts.push(`export type ${p}ErrorCode = ${codes};`);
      parts.push('');
    }
    return parts.join('\n');
  }

  emitValidatorsFile(ir: ContractIR, ctx: EmitterContext): string {
    const header = ctx.options.headerComment ?? `// Auto-generated runtime validators for ${ir.contract.id} (v${ir.contract.version}).`;
    const lines: string[] = [header];
    const modelNames = ir.models.map((m) => m.name);
    if (modelNames.length > 0) {
      lines.push(`import type { ${modelNames.join(', ')} } from './models.mts';`);
    }
    lines.push('');
    lines.push('function isPlainObject(value: unknown): value is Record<string, unknown> {');
    lines.push("  return value !== null && typeof value === 'object' && !Array.isArray(value);");
    lines.push('}');
    lines.push('');
    const emittedValidators = new Set<string>();
    for (const model of ir.models) {
      emittedValidators.add(`validate${model.name}`);
      lines.push(this.emitValidator(model), '');
    }
    for (const op of ir.operations) {
      const fnName = `validate${ir.contract.pascalName}${op.pascalName}Result`;
      if (emittedValidators.has(fnName)) continue;
      emittedValidators.add(fnName);
      lines.push(`export function ${fnName}(value: unknown, path = '$'): string[] {`);
      if (op.resultModelName) {
        lines.push(`  return validate${op.resultModelName}(value, path);`);
      } else {
        lines.push('  const errors: string[] = [];');
        lines.push(...renderFieldValidator('value', op.resultType, 'path', '  '));
        lines.push('  return errors;');
      }
      lines.push('}');
      lines.push('');
      void ctx;
    }
    return lines.join('\n');
  }

  emitConsumerPort(ir: ContractIR, ctx: EmitterContext): string {
    const p = ir.contract.pascalName;
    const header = ctx.options.headerComment ?? `// Auto-generated consumer client & port for ${ir.contract.id} (v${ir.contract.version}).`;
    const typeImports = new Set<string>([`${p}OperationMap`, `${p}OperationName`]);
    for (const op of ir.operations) {
      if (op.paramsModelName) typeImports.add(op.paramsModelName);
      if (op.resultModelName) typeImports.add(op.resultModelName);
    }
    for (const model of ir.models) {
      typeImports.add(model.name);
    }
    const lines: string[] = [
      header,
      `import type { ${[...typeImports].sort().join(', ')} } from './models.mts';`,
      '',
      'export interface ContractInvokeError {',
      '  readonly code: string;',
      '  readonly message: string;',
      '  readonly retryable?: boolean;',
      '}',
      '',
      'export interface ContractInvokeEnvelope<TResult> {',
      '  readonly ok: boolean;',
      '  readonly result?: TResult;',
      '  readonly error?: ContractInvokeError;',
      '}',
      '',
      `export interface ${p}TransportInvoker {`,
      `  invoke<TOp extends ${p}OperationName>(`,
      '    op: TOp,',
      `    params: ${p}OperationMap[TOp]['params'],`,
      `  ): Promise<ContractInvokeEnvelope<${p}OperationMap[TOp]['result']>>;`,
      '}',
      '',
      `export abstract class ${p}ConsumerPort {`,
      `  readonly contractId = '${escapeSingleQuote(ir.contract.id)}' as const;`,
      `  readonly contractVersion = '${escapeSingleQuote(ir.contract.version)}' as const;`,
      `  protected readonly invoker: ${p}TransportInvoker;`,
      '',
      `  constructor(invoker: ${p}TransportInvoker) {`,
      '    this.invoker = invoker;',
      '  }',
      '',
      `  invoke<TOp extends ${p}OperationName>(`,
      '    op: TOp,',
      `    params: ${p}OperationMap[TOp]['params'],`,
      `  ): Promise<ContractInvokeEnvelope<${p}OperationMap[TOp]['result']>> {`,
      '    return this.invoker.invoke(op, params);',
      '  }',
    ];

    for (const op of ir.operations) {
      const paramStr = ctx.renderType(op.paramsType);
      const resultStr = ctx.renderType(op.resultType);
      const defaultEmpty = paramStr === 'Record<string, never>' ? ' = {}' : '';
      lines.push('');
      if (op.summary) lines.push(`  /** ${op.summary} */`);
      lines.push(`  ${op.camelName}(params: ${paramStr}${defaultEmpty}): Promise<ContractInvokeEnvelope<${resultStr}>> {`);
      lines.push(`    return this.invoke('${escapeSingleQuote(op.name)}', params);`);
      lines.push('  }');
    }
    lines.push('}');
    lines.push('');
    lines.push(`export class Default${p}Client extends ${p}ConsumerPort {}`);
    lines.push('');
    return lines.join('\n');
  }

  emitProviderBase(ir: ContractIR, ctx: EmitterContext): string {
    const p = ir.contract.pascalName;
    const header = ctx.options.headerComment ?? `// Auto-generated provider base class for ${ir.contract.id} (v${ir.contract.version}).`;
    const typeImports = new Set<string>([`${p}OperationMap`, `${p}OperationName`]);
    for (const model of ir.models) typeImports.add(model.name);
    const lines: string[] = [
      header,
      `import type { ${[...typeImports].sort().join(', ')} } from './models.mts';`,
      '',
      `export type ${p}Handler<TParams, TResult> = (params: TParams) => Promise<TResult> | TResult;`,
      '',
      `export type ${p}Handlers = {`,
      `  readonly [TOp in ${p}OperationName]: ${p}Handler<${p}OperationMap[TOp]['params'], ${p}OperationMap[TOp]['result']>;`,
      '};',
      '',
      `export class ${p}ProviderError extends Error {`,
      '  readonly code: string;',
      '  readonly retryable: boolean;',
      '',
      '  constructor(code: string, message: string, retryable = false) {',
      '    super(message);',
      `    this.name = '${p}ProviderError';`,
      '    this.code = code;',
      '    this.retryable = retryable;',
      '  }',
      '}',
      '',
      `export abstract class ${p}ProviderBase {`,
      `  readonly contractId = '${escapeSingleQuote(ir.contract.id)}' as const;`,
      `  readonly contractVersion = '${escapeSingleQuote(ir.contract.version)}' as const;`,
      '',
      `  protected getHandlers(): Partial<${p}Handlers> {`,
      '    return {};',
      '  }',
      '',
      `  async handle<TOp extends ${p}OperationName>(`,
      '    op: TOp,',
      `    params: ${p}OperationMap[TOp]['params'],`,
      `  ): Promise<${p}OperationMap[TOp]['result']> {`,
      '    const handlers = this.getHandlers();',
      '    const fn = handlers[op];',
      "    if (typeof fn !== 'function') {",
      `      throw new ${p}ProviderError('UNSUPPORTED_OP', \`Unsupported operation "\${op}"\`);`,
      '    }',
      '    return fn(params);',
      '  }',
      '}',
      '',
    ];
    void ctx;
    return lines.join('\n');
  }

  emitMockDouble(ir: ContractIR, ctx: EmitterContext): string {
    const p = ir.contract.pascalName;
    const header = ctx.options.headerComment ?? `// Auto-generated in-memory mock provider seeded from TCK fixtures for ${ir.contract.id}.`;
    const fixtures = ir.tck?.fixtures ?? [];
    const lines: string[] = [
      header,
      `import type { ${p}OperationMap, ${p}OperationName } from './models.mts';`,
      `import { ${p}ProviderBase, ${p}ProviderError, type ${p}Handlers } from './provider.mts';`,
      '',
      `export interface ${p}MockFixture {`,
      '  readonly id: string;',
      `  readonly op: ${p}OperationName;`,
      '  readonly params: Record<string, unknown>;',
      '  readonly expectOk: boolean;',
      '  readonly result?: unknown;',
      '  readonly errorCode?: string;',
      '  readonly errorMessage?: string;',
      '}',
      '',
      `export const ${toCamelCase(p).toUpperCase()}_FIXTURES: readonly ${p}MockFixture[] = ${JSON.stringify(
        fixtures.map((f) => ({
          id: f.id,
          op: f.op,
          params: f.params,
          expectOk: f.expectOk,
          result: f.result,
          errorCode: f.errorCode,
          errorMessage: f.errorMessage,
        })),
        null,
        2,
      )};`,
      '',
      `export class Mock${p}Provider extends ${p}ProviderBase {`,
      `  private readonly overrides: Partial<${p}Handlers> = {};`,
      `  private readonly fixtures: readonly ${p}MockFixture[];`,
      '',
      `  constructor(fixtures: readonly ${p}MockFixture[] = ${toCamelCase(p).toUpperCase()}_FIXTURES) {`,
      '    super();',
      '    this.fixtures = fixtures;',
      '  }',
      '',
      `  withHandler<TOp extends ${p}OperationName>(`,
      '    op: TOp,',
      `    handler: ${p}Handlers[TOp],`,
      '  ): this {',
      '    (this.overrides as Record<string, unknown>)[op] = handler;',
      '    return this;',
      '  }',
      '',
      `  override async handle<TOp extends ${p}OperationName>(`,
      '    op: TOp,',
      `    params: ${p}OperationMap[TOp]['params'],`,
      `  ): Promise<${p}OperationMap[TOp]['result']> {`,
      '    const overrideFn = this.overrides[op];',
      "    if (typeof overrideFn === 'function') {",
      '      return overrideFn(params);',
      '    }',
      '    const paramsJson = JSON.stringify(params ?? {});',
      '    const exact = this.fixtures.find((f) => f.op === op && JSON.stringify(f.params ?? {}) === paramsJson);',
      '    const match = exact ?? this.fixtures.find((f) => f.op === op);',
      '    if (match) {',
      '      if (!match.expectOk) {',
      `        throw new ${p}ProviderError(match.errorCode ?? 'INTERNAL', match.errorMessage ?? 'Fixture failure');`,
      '      }',
      `      return match.result as ${p}OperationMap[TOp]['result'];`,
      '    }',
      `    throw new ${p}ProviderError('UNSUPPORTED_OP', \`No mock fixture or handler for op "\${op}"\`);`,
      '  }',
      '}',
      '',
    ];
    void ctx;
    return lines.join('\n');
  }

  emitTckSuite(ir: ContractIR, ctx: EmitterContext): string {
    const p = ir.contract.pascalName;
    const header = ctx.options.headerComment ?? `// Auto-generated node:test TCK suite for ${ir.contract.id} (v${ir.contract.version}).`;
    const validatorImports = ir.operations.map((op) => `validate${p}${op.pascalName}Result`);
    const fixtures = (ir.tck?.fixtures ?? []).filter((f) => f.expectOk);
    const lines: string[] = [
      header,
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      `import { Mock${p}Provider, ${toCamelCase(p).toUpperCase()}_FIXTURES } from './mock.mts';`,
      `import { ${p}ProviderError } from './provider.mts';`,
      ...(validatorImports.length > 0 ? [`import { ${validatorImports.join(', ')} } from './validators.mts';`] : []),
      '',
      `test('${escapeSingleQuote(ir.contract.id)}: generated mock satisfies TCK fixtures and schema validators', async () => {`,
      `  const mock = new Mock${p}Provider();`,
      `  for (const fix of ${toCamelCase(p).toUpperCase()}_FIXTURES) {`,
      '    if (fix.expectOk) {',
      '      const res = await mock.handle(fix.op, fix.params as never);',
      '      assert.ok(res !== undefined);',
      '    }',
      '  }',
      '  await assert.rejects(',
      "    () => mock.handle('__nonexistent_op__' as never, {} as never),",
      `    (err: unknown) => err instanceof ${p}ProviderError && err.code === 'UNSUPPORTED_OP',`,
      '  );',
      '});',
      '',
    ];
    for (const fix of fixtures) {
      const opMeta = ir.operations.find((o) => o.name === fix.op);
      if (!opMeta) continue;
      lines.push(`test('${escapeSingleQuote(ir.contract.id)} fixture [${escapeSingleQuote(fix.id)}]: ${escapeSingleQuote(fix.op)}', async () => {`);
      lines.push(`  const mock = new Mock${p}Provider();`);
      lines.push(`  const res = await mock.handle('${escapeSingleQuote(fix.op)}', ${JSON.stringify(fix.params)});`);
      lines.push(`  const errors = validate${p}${opMeta.pascalName}Result(res);`);
      lines.push('  assert.deepEqual(errors, []);');
      lines.push('});');
      lines.push('');
    }
    void ctx;
    return lines.join('\n');
  }

  emitManifest(ir: ContractIR, ctx: EmitterContext): GeneratedFile {
    const manifest = {
      contractId: ir.contract.id,
      contractVersion: ir.contract.version,
      target: this.id,
      packageName: ctx.options.packageName ?? ir.contract.slug,
      models: ir.models.map((m) => ({ name: m.name, kind: m.kind })),
      operations: ir.operations.map((o) => o.name),
      events: ir.events.map((e) => e.type),
      errors: ir.errors.map((e) => e.code),
    };
    return {
      path: 'manifest.json',
      content: `${JSON.stringify(manifest, null, 2)}\n`,
      kind: 'manifest',
    };
  }

  emitBundle(ir: ContractIR, options: CodegenOptions = {}): GeneratedArtifactBundle {
    const ctx: EmitterContext = {
      ir,
      options,
      renderType: renderTsType,
    };
    const files: GeneratedFile[] = [
      { path: 'models.mts', content: this.emitModelsFile(ir, ctx), kind: 'models' },
      { path: 'validators.mts', content: this.emitValidatorsFile(ir, ctx), kind: 'validators' },
      { path: 'client.mts', content: this.emitConsumerPort(ir, ctx), kind: 'client' },
      { path: 'provider.mts', content: this.emitProviderBase(ir, ctx), kind: 'provider' },
    ];
    if (options.emitMocks !== false) {
      files.push({ path: 'mock.mts', content: this.emitMockDouble(ir, ctx), kind: 'mock' });
    }
    if (options.emitTests !== false) {
      files.push({ path: 'contract.test.mts', content: this.emitTckSuite(ir, ctx), kind: 'tck' });
    }
    files.push(this.emitManifest(ir, ctx));
    return {
      targetId: this.id,
      contractId: ir.contract.id,
      contractVersion: ir.contract.version,
      files,
    };
  }
}
