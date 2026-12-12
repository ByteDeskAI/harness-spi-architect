import { ContractCodegenEngine, TypeScriptTarget, renderTsType } from '../codegen-core/index.mts';
import type { ContractIR } from '../codegen-core/ir.mts';
import type { EmitterContext } from '../codegen-core/target.mts';
import type { ContractSpecification } from '../types.mts';

function formatPropKey(name: string): string {
  return /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name) ? name : JSON.stringify(name);
}

function escapeSingleQuote(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * Generates `lib/generated-contracts.mts` directly from `CONTRACTS` (`catalog/src/contracts.mts`)
 * so that `lib/types.mts` has zero manual schema-to-type drift.
 */
export function emitBuiltInContractsRegistryFile(
  contracts: readonly ContractSpecification[],
  options: { readonly typesImportPath?: string } = {},
): string {
  const typesImport = options.typesImportPath ?? './types.mts';
  const engine = new ContractCodegenEngine();
  const tsTarget = new TypeScriptTarget();

  const irs: ContractIR[] = contracts.map((c) => engine.normalize(c, null));
  const emittedModelNames = new Set<string>();
  const lines: string[] = [
    '// AUTO-GENERATED FILE — DO NOT EDIT MANUALLY.',
    '// Generated from `catalog/src/contracts.mts` via `lib/spi-codegen/registry-emitter.mts`.',
    `import type { SpiContractDef, SpiOperationDef } from '${escapeSingleQuote(typesImport)}';`,
    '',
  ];

  for (const ir of irs) {
    const ctx: EmitterContext = {
      ir,
      options: {},
      renderType: renderTsType,
    };
    lines.push(`// === ${ir.contract.id} (v${ir.contract.version}) ===`, '');
    for (const model of ir.models) {
      if (emittedModelNames.has(model.name)) continue;
      emittedModelNames.add(model.name);
      if (model.kind === 'named-struct') lines.push(tsTarget.emitStruct(model, ctx), '');
      else if (model.kind === 'closed-enum') lines.push(tsTarget.emitClosedEnum(model), '');
      else if (model.kind === 'open-enum') lines.push(tsTarget.emitOpenEnum(model), '');
      else if (model.kind === 'tagged-union') lines.push(tsTarget.emitTaggedUnion(model, ctx), '');
    }

    const p = ir.contract.pascalName;
    lines.push(`export interface ${p}`);
    lines.push('  extends SpiContractDef<');
    lines.push(`    '${escapeSingleQuote(ir.contract.id)}',`);
    lines.push(`    '${ir.contract.role}',`);
    lines.push('    {');
    for (const op of ir.operations) {
      lines.push(
        `      ${formatPropKey(op.name)}: SpiOperationDef<${renderTsType(op.paramsType)}, ${renderTsType(op.resultType)}>;`,
      );
    }
    lines.push('    },');
    if (ir.events.length === 0) {
      lines.push('    Record<string, Record<string, unknown>>');
    } else {
      lines.push('    {');
      for (const ev of ir.events) {
        lines.push(`      ${formatPropKey(ev.type)}: ${renderTsType(ev.payloadType)};`);
      }
      lines.push('    }');
    }
    lines.push('  > {}');
    lines.push('');

    if (ir.errors.length > 0) {
      const codes = ir.errors.map((e) => `'${escapeSingleQuote(e.code)}'`).join(' | ');
      lines.push(`export type ${p}ErrorCode = ${codes};`);
      lines.push('');
    }
  }

  lines.push('export interface GeneratedSpiContractRegistry {');
  for (const ir of irs) {
    lines.push(`  '${escapeSingleQuote(ir.contract.id)}': ${ir.contract.pascalName};`);
  }
  lines.push('}');
  lines.push('');

  return lines.join('\n');
}
