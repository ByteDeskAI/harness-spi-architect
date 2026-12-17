// SPI-agnostic & transport-agnostic Polyglot Contract Codegen Core.
// Provides: JSON Schema -> Closed Algebraic ContractIR normalizer + GoF Strategy LanguageTarget registry.

export {
  visitIrType,
  type ContractIR,
  type ContractMetadataIR,
  type IrClosedEnumModel,
  type IrErrorSpec,
  type IrEvent,
  type IrInlineEnumType,
  type IrInlineStructType,
  type IrListType,
  type IrMapType,
  type IrModel,
  type IrNamedStructModel,
  type IrNullableType,
  type IrOpenEnumModel,
  type IrOperation,
  type IrPrimitiveKind,
  type IrPrimitiveType,
  type IrRecordField,
  type IrRefType,
  type IrTaggedUnionModel,
  type IrTaggedUnionVariant,
  type IrTckFixture,
  type IrTckNegativeCheck,
  type IrTckSuite,
  type IrType,
  type IrTypeVisitor,
  type IrUnionType,
} from './ir.mts';

export {
  contractIdToPascal,
  contractIdToSlug,
  normalizeContractToIR,
  toCamelCase,
  toPascalCase,
  type RawContractInput,
  type RawErrorInput,
  type RawEventInput,
  type RawJsonSchema,
  type RawOperationInput,
  type RawTckInput,
} from './normalizer.mts';

export {
  type CodegenOptions,
  type EmitterContext,
  type GeneratedArtifactBundle,
  type GeneratedFile,
  type LanguageTarget,
} from './target.mts';

export { BridgeTarget } from './targets/bridge.mts';
export { GoTarget, goModulePath, renderGoKernel, renderGoType } from './targets/go.mts';
export { PythonTarget, renderPyType, renderPythonKernel, toSnakeCase } from './targets/py.mts';
export { SwiftTarget, renderSwiftKernel, renderSwiftType, swiftPackageName } from './targets/swift.mts';
export { TypeScriptTarget, renderTsType } from './targets/ts.mts';

export {
  MCP_SERVER_RUNTIME_TCK_CONTRACT,
  McpServerEmitterRegistry,
  OperationSpecValidationError,
  formatMcpToolDescription,
  generateMcpServer,
  runMcpServerRuntimeTck,
  validateOperationSpec,
  type McpServerCodegenOptions,
  type McpServerCodegenTarget,
  type McpServerRuntimeTckCheck,
  type McpServerRuntimeTckOptions,
  type McpServerRuntimeTckReport,
  type McpServerTargetEmitter,
  type McpTckCliResult,
  type McpTckCommandSpec,
  type McpTckJsonRpcRequest,
  type McpTckJsonRpcResponse,
  type McpTckSampleCall,
  type NormalizedOperationEntry,
  type OperationEntryV1,
  type OperationServiceMetaV1,
  type OperationSpecV1,
} from './mcp-server.mts';

import type { ContractIR } from './ir.mts';
import { normalizeContractToIR, type RawContractInput, type RawTckInput } from './normalizer.mts';
import type { CodegenOptions, GeneratedArtifactBundle, LanguageTarget } from './target.mts';
import { BridgeTarget } from './targets/bridge.mts';
import { GoTarget } from './targets/go.mts';
import { PythonTarget } from './targets/py.mts';
import { SwiftTarget } from './targets/swift.mts';
import { TypeScriptTarget } from './targets/ts.mts';

const TARGET_ALIASES: Record<string, string> = {
  typescript: 'ts',
  python: 'py',
  golang: 'go',
};

export class LanguageTargetRegistry {
  private readonly targets = new Map<string, LanguageTarget>();

  constructor(initial: readonly LanguageTarget[] = []) {
    for (const target of initial) {
      this.register(target);
    }
  }

  static createDefault(): LanguageTargetRegistry {
    return new LanguageTargetRegistry([
      new TypeScriptTarget(),
      new PythonTarget(),
      new GoTarget(),
      new SwiftTarget(),
      new BridgeTarget(),
    ]);
  }

  register(target: LanguageTarget): this {
    this.targets.set(target.id, target);
    return this;
  }

  get(id: string): LanguageTarget | undefined {
    const normalized = TARGET_ALIASES[id.toLowerCase()] ?? id.toLowerCase();
    return this.targets.get(normalized);
  }

  has(id: string): boolean {
    const normalized = TARGET_ALIASES[id.toLowerCase()] ?? id.toLowerCase();
    return this.targets.has(normalized);
  }

  list(): string[] {
    return [...this.targets.keys()];
  }
}

export class ContractCodegenEngine {
  private readonly registry: LanguageTargetRegistry;

  constructor(registry: LanguageTargetRegistry = LanguageTargetRegistry.createDefault()) {
    this.registry = registry;
  }

  normalize(contract: RawContractInput, tck: RawTckInput | null = null): ContractIR {
    return normalizeContractToIR(contract, tck);
  }

  generateFromIR(ir: ContractIR, targetId = 'ts', options: CodegenOptions = {}): GeneratedArtifactBundle {
    const target = this.registry.get(targetId);
    if (!target) {
      throw new Error(`Unknown codegen target "${targetId}" (available: ${this.registry.list().join(', ')})`);
    }
    return target.emitBundle(ir, options);
  }

  generate(
    contract: RawContractInput,
    {
      tck = null,
      target = 'ts',
      options = {},
    }: {
      readonly tck?: RawTckInput | null;
      readonly target?: string;
      readonly options?: CodegenOptions;
    } = {},
  ): GeneratedArtifactBundle {
    const ir = this.normalize(contract, tck);
    return this.generateFromIR(ir, target, options);
  }

  listTargets(): string[] {
    return this.registry.list();
  }
}

export function createCodegenEngine(registry?: LanguageTargetRegistry): ContractCodegenEngine {
  return new ContractCodegenEngine(registry);
}
