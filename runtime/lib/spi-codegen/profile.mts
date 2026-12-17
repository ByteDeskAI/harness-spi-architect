import {
  ContractCodegenEngine,
  renderTsType,
  type CodegenOptions,
  type ContractIR,
  type GeneratedArtifactBundle,
  type GeneratedFile,
} from '../codegen-core/index.mts';
import { SPI_VERSION } from '../paths.mts';
import type { Cardinality, ContractSpecification, TckSuite } from '../types.mts';

export interface SpiCodegenOptions extends CodegenOptions {
  readonly sdkImportPath?: string;
  readonly typesImportPath?: string;
  readonly providerId?: string;
  readonly pluginName?: string;
  readonly transport?: 'exec' | 'static' | 'state' | 'ipc' | 'hybrid';
  readonly emitCapabilities?: boolean;
  readonly emitDescriptor?: boolean;
}

export interface SpiGeneratedBundle {
  readonly contractId: string;
  readonly contractVersion: string;
  readonly ir: ContractIR;
  readonly coreBundle: GeneratedArtifactBundle;
  readonly spiFiles: readonly GeneratedFile[];
}

function portBaseForCardinality(role: string): 'SingletonPort' | 'CollectionPort' | 'PipelinePort' {
  const c = role as Cardinality;
  if (c === 'collection') return 'CollectionPort';
  if (c === 'pipeline') return 'PipelinePort';
  return 'SingletonPort';
}

function escapeSingleQuote(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function formatPropKey(name: string): string {
  return /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name) ? name : JSON.stringify(name);
}

export class SpiCodegenProfile {
  private readonly engine: ContractCodegenEngine;

  constructor(engine: ContractCodegenEngine = new ContractCodegenEngine()) {
    this.engine = engine;
  }

  generateTypeScript(
    contract: ContractSpecification,
    tck: TckSuite | null = null,
    options: SpiCodegenOptions = {},
  ): SpiGeneratedBundle {
    return this.generateForTarget(contract, tck, 'ts', options);
  }

  generateForTarget(
    contract: ContractSpecification,
    tck: TckSuite | null = null,
    targetId = 'ts',
    options: SpiCodegenOptions = {},
  ): SpiGeneratedBundle {
    const ir = this.engine.normalize(contract, tck);
    const coreBundle = this.engine.generateFromIR(ir, targetId, options);
    const spiFiles: GeneratedFile[] = [];

    if (coreBundle.targetId === 'ts') {
      spiFiles.push(this.emitSpiBindingFile(ir, options));
    }
    if (options.emitCapabilities !== false) {
      spiFiles.push(this.emitCapabilitiesFragment(ir, options));
    }
    if (options.emitDescriptor !== false) {
      spiFiles.push(this.emitProviderDescriptorTemplate(ir, options, coreBundle.targetId));
    }

    return {
      contractId: contract.id,
      contractVersion: contract.version,
      ir,
      coreBundle,
      spiFiles,
    };
  }

  emitSpiBindingFile(ir: ContractIR, options: SpiCodegenOptions = {}): GeneratedFile {
    const sdkImport = options.sdkImportPath ?? 'harness-spi';
    const typesImport = options.typesImportPath ?? 'harness-spi/types';
    const p = ir.contract.pascalName;
    const portBase = portBaseForCardinality(ir.contract.role);
    const providerId = options.providerId ?? `${ir.contract.slug.replace(/@.*/, '')}-provider`;
    const modelNames = ir.models.map((m) => m.name);

    const lines: string[] = [
      `// Auto-generated Harness SPI binding for ${ir.contract.id} (v${ir.contract.version}).`,
      `import { ExecProviderBase, ${portBase}, type SpiOperationHandlers } from '${escapeSingleQuote(sdkImport)}';`,
      `import type { ExecTransportConfig, SpiContractDef, SpiOperationDef } from '${escapeSingleQuote(typesImport)}';`,
      ...(modelNames.length > 0 ? [`import type { ${modelNames.join(', ')} } from './models.mts';`] : []),
      '',
      `export interface ${p}Contract`,
      '  extends SpiContractDef<',
      `    '${escapeSingleQuote(ir.contract.id)}',`,
      `    '${ir.contract.role}',`,
      '    {',
      ...ir.operations.map(
        (op) =>
          `      ${formatPropKey(op.name)}: SpiOperationDef<${renderTsType(op.paramsType)}, ${renderTsType(op.resultType)}>;`,
      ),
      '    },',
      '    {',
      ...ir.events.map((ev) => `      ${formatPropKey(ev.type)}: ${renderTsType(ev.payloadType)};`),
      '    }',
      '  > {}',
      '',
      `declare module '${escapeSingleQuote(typesImport)}' {`,
      '  interface SpiContractRegistry {',
      `    '${escapeSingleQuote(ir.contract.id)}': ${p}Contract;`,
      '  }',
      '}',
      '',
      `export class ${p}SpiPort extends ${portBase}<${p}Contract> {}`,
      '',
      `export abstract class ${p}ExecProviderBase extends ExecProviderBase<${p}Contract> {`,
      `  override readonly contract = '${escapeSingleQuote(ir.contract.id)}' as const;`,
      `  override readonly contractVersion = '${escapeSingleQuote(ir.contract.version)}';`,
      `  override readonly id: string = '${escapeSingleQuote(providerId)}';`,
      `  override readonly features: readonly string[] = ${JSON.stringify(ir.contract.featuresRequired)};`,
      '  abstract override readonly execConfig: ExecTransportConfig;',
      '',
      `  protected abstract override getHandlers(): Partial<SpiOperationHandlers<${p}Contract>>;`,
      '}',
      '',
    ];

    return {
      path: 'spi-binding.mts',
      content: lines.join('\n'),
      kind: 'client',
    };
  }

  emitCapabilitiesFragment(ir: ContractIR, options: SpiCodegenOptions = {}): GeneratedFile {
    const providerId = options.providerId ?? `${ir.contract.slug.replace(/@.*/, '')}-provider`;
    const pluginName = options.pluginName ?? providerId;
    const majorMatch = ir.contract.version.match(/^(\d+)\./);
    const range = majorMatch && Number(majorMatch[1]) > 0 ? `^${ir.contract.version}` : `~${ir.contract.version}`;
    const doc = {
      spiVersion: SPI_VERSION,
      plugin: pluginName,
      version: '0.1.0',
      provides: [
        {
          contract: ir.contract.id,
          contractVersion: ir.contract.version,
          id: providerId,
          features: ir.contract.featuresRequired,
          transports: [options.transport ?? 'exec'],
        },
      ],
      consumes: [
        {
          contract: ir.contract.id,
          contractRange: range,
          cardinality: ir.contract.role,
          requiredFeatures: ir.contract.featuresRequired,
        },
      ],
    };
    return {
      path: 'capabilities.fragment.json',
      content: `${JSON.stringify(doc, null, 2)}\n`,
      kind: 'manifest',
    };
  }

  emitProviderDescriptorTemplate(
    ir: ContractIR,
    options: SpiCodegenOptions = {},
    targetId = 'ts',
  ): GeneratedFile {
    const providerId = options.providerId ?? `${ir.contract.slug.replace(/@.*/, '')}-provider`;
    const transport = options.transport ?? 'exec';
    const execSpec =
      targetId === 'py'
        ? { command: 'python3', args: ['./provider.py'], timeoutMs: 5000 }
        : targetId === 'go'
          ? { command: 'go', args: ['run', '.'], timeoutMs: 5000 }
          : targetId === 'swift'
            ? { command: 'swift', args: ['run'], timeoutMs: 10000 }
            : targetId === 'bridge'
              ? { command: 'bash', args: ['./spi-bridge.sh', '--serve', providerId], timeoutMs: 5000 }
              : { command: 'node', args: ['./provider.mts'], timeoutMs: 5000 };
    const doc: Record<string, unknown> = {
      spiVersion: SPI_VERSION,
      contract: ir.contract.id,
      contractVersion: ir.contract.version,
      id: providerId,
      name: `${ir.contract.name} Provider`,
      version: '0.1.0',
      enabled: true,
      priority: 100,
      features: ir.contract.featuresRequired,
      transport,
      ...(transport === 'exec' ? { exec: execSpec } : {}),
    };
    return {
      path: `provider-descriptor.${ir.contract.slug}.json`,
      content: `${JSON.stringify(doc, null, 2)}\n`,
      kind: 'manifest',
    };
  }
}
