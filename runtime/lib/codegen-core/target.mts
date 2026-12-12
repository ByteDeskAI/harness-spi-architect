import type {
  ContractIR,
  IrClosedEnumModel,
  IrModel,
  IrNamedStructModel,
  IrOpenEnumModel,
  IrPrimitiveType,
  IrTaggedUnionModel,
  IrType,
} from './ir.mts';

export interface CodegenOptions {
  readonly packageName?: string;
  readonly headerComment?: string;
  readonly emitTests?: boolean;
  readonly emitMocks?: boolean;
}

export interface EmitterContext {
  readonly ir: ContractIR;
  readonly options: CodegenOptions;
  readonly renderType: (type: IrType) => string;
}

export interface GeneratedFile {
  readonly path: string;
  readonly content: string;
  readonly kind: 'models' | 'validators' | 'client' | 'provider' | 'mock' | 'tck' | 'manifest' | 'kernel';
}

export interface GeneratedArtifactBundle {
  readonly targetId: string;
  readonly contractId: string;
  readonly contractVersion: string;
  readonly files: readonly GeneratedFile[];
}

/**
 * GoF Strategy interface for target-language emitters.
 * Each language implements ~10 pure functions consuming the topologically sorted `ContractIR`.
 */
export interface LanguageTarget {
  readonly id: string;
  readonly displayName: string;
  readonly fileExtension: string;

  mapPrimitive(type: IrPrimitiveType): string;
  emitStruct(model: IrNamedStructModel, ctx: EmitterContext): string;
  emitClosedEnum(model: IrClosedEnumModel, ctx: EmitterContext): string;
  emitOpenEnum(model: IrOpenEnumModel, ctx: EmitterContext): string;
  emitTaggedUnion(model: IrTaggedUnionModel, ctx: EmitterContext): string;
  emitValidator(model: IrModel, ctx: EmitterContext): string;
  emitConsumerPort(ir: ContractIR, ctx: EmitterContext): string;
  emitProviderBase(ir: ContractIR, ctx: EmitterContext): string;
  emitMockDouble(ir: ContractIR, ctx: EmitterContext): string;
  emitTckSuite(ir: ContractIR, ctx: EmitterContext): string;
  emitManifest(ir: ContractIR, ctx: EmitterContext): GeneratedFile;
  emitBundle(ir: ContractIR, options?: CodegenOptions): GeneratedArtifactBundle;
}
