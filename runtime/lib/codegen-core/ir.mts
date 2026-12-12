// Closed Algebraic Type IR & GoF Visitor for Polyglot Contract Codegen (100% transport- & SPI-agnostic).

export type IrPrimitiveKind = 'string' | 'number' | 'integer' | 'boolean' | 'null' | 'unknown';

export interface IrPrimitiveType {
  readonly kind: 'primitive';
  readonly primitive: IrPrimitiveKind;
}

export interface IrRefType {
  readonly kind: 'ref';
  readonly name: string;
}

export interface IrListType {
  readonly kind: 'list';
  readonly elementType: IrType;
}

export interface IrMapType {
  readonly kind: 'map';
  readonly valueType: IrType;
}

export interface IrNullableType {
  readonly kind: 'nullable';
  readonly innerType: IrType;
}

export interface IrUnionType {
  readonly kind: 'union';
  readonly variants: readonly IrType[];
}

export interface IrRecordField {
  readonly name: string;
  readonly type: IrType;
  readonly required: boolean;
  readonly description?: string;
  readonly deprecated?: boolean;
  readonly defaultValue?: unknown;
}

export interface IrInlineStructType {
  readonly kind: 'inline-struct';
  readonly fields: readonly IrRecordField[];
  readonly additionalProperties?: boolean | IrType;
}

export interface IrInlineEnumType {
  readonly kind: 'inline-enum';
  readonly open: boolean;
  readonly values: readonly string[];
}

export type IrType =
  | IrPrimitiveType
  | IrRefType
  | IrListType
  | IrMapType
  | IrNullableType
  | IrUnionType
  | IrInlineStructType
  | IrInlineEnumType;

export interface IrTypeVisitor<TResult> {
  visitPrimitive(type: IrPrimitiveType): TResult;
  visitRef(type: IrRefType): TResult;
  visitList(type: IrListType): TResult;
  visitMap(type: IrMapType): TResult;
  visitNullable(type: IrNullableType): TResult;
  visitUnion(type: IrUnionType): TResult;
  visitInlineStruct(type: IrInlineStructType): TResult;
  visitInlineEnum(type: IrInlineEnumType): TResult;
}

export function visitIrType<TResult>(type: IrType, visitor: IrTypeVisitor<TResult>): TResult {
  switch (type.kind) {
    case 'primitive':
      return visitor.visitPrimitive(type);
    case 'ref':
      return visitor.visitRef(type);
    case 'list':
      return visitor.visitList(type);
    case 'map':
      return visitor.visitMap(type);
    case 'nullable':
      return visitor.visitNullable(type);
    case 'union':
      return visitor.visitUnion(type);
    case 'inline-struct':
      return visitor.visitInlineStruct(type);
    case 'inline-enum':
      return visitor.visitInlineEnum(type);
  }
}

export interface IrNamedStructModel {
  readonly kind: 'named-struct';
  readonly name: string;
  readonly description?: string;
  readonly fields: readonly IrRecordField[];
  readonly additionalProperties?: boolean | IrType;
  readonly deprecated?: boolean;
  readonly synthetic?: boolean;
}

export interface IrClosedEnumModel {
  readonly kind: 'closed-enum';
  readonly name: string;
  readonly description?: string;
  readonly values: readonly string[];
  readonly deprecated?: boolean;
  readonly synthetic?: boolean;
}

export interface IrOpenEnumModel {
  readonly kind: 'open-enum';
  readonly name: string;
  readonly description?: string;
  readonly values: readonly string[];
  readonly deprecated?: boolean;
  readonly synthetic?: boolean;
}

export interface IrTaggedUnionVariant {
  readonly tagValue: string;
  readonly type: IrType;
}

export interface IrTaggedUnionModel {
  readonly kind: 'tagged-union';
  readonly name: string;
  readonly description?: string;
  readonly discriminator: string;
  readonly variants: readonly IrTaggedUnionVariant[];
  readonly deprecated?: boolean;
  readonly synthetic?: boolean;
}

export type IrModel =
  | IrNamedStructModel
  | IrClosedEnumModel
  | IrOpenEnumModel
  | IrTaggedUnionModel;

export interface IrOperation {
  readonly name: string;
  readonly pascalName: string;
  readonly camelName: string;
  readonly required: boolean;
  readonly feature?: string;
  readonly summary?: string;
  readonly deprecated?: boolean;
  readonly deprecationMessage?: string;
  readonly errors: readonly string[];
  readonly paramsType: IrType;
  readonly resultType: IrType;
  readonly paramsModelName?: string;
  readonly resultModelName?: string;
}

export interface IrEvent {
  readonly type: string;
  readonly pascalName: string;
  readonly summary?: string;
  readonly deprecated?: boolean;
  readonly payloadType: IrType;
}

export interface IrErrorSpec {
  readonly code: string;
  readonly summary?: string;
  readonly retryable: boolean;
  readonly detailType?: IrType;
}

export interface IrTckFixture {
  readonly id: string;
  readonly title?: string;
  readonly op: string;
  readonly whenFeature?: string;
  readonly params: Record<string, unknown>;
  readonly expectOk: boolean;
  readonly result?: unknown;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export interface IrTckNegativeCheck {
  readonly id: string;
  readonly title: string;
  readonly op: string;
  readonly whenFeature?: string;
  readonly optional?: boolean;
  readonly params: Record<string, unknown>;
  readonly expectErrorCode: string;
}

export interface IrTckSuite {
  readonly summary: string;
  readonly requiredFeatures: readonly string[];
  readonly fixtures: readonly IrTckFixture[];
  readonly negative: readonly IrTckNegativeCheck[];
}

export interface ContractMetadataIR {
  readonly id: string;
  readonly slug: string;
  readonly pascalName: string;
  readonly name: string;
  readonly version: string;
  readonly summary: string;
  readonly role: string;
  readonly failMode: string;
  readonly featuresRequired: readonly string[];
  readonly featuresOptional: readonly string[];
  readonly supportedTransports: readonly string[];
}

export interface ContractIR {
  readonly irVersion: '1.0';
  readonly contract: ContractMetadataIR;
  readonly models: readonly IrModel[];
  readonly operations: readonly IrOperation[];
  readonly events: readonly IrEvent[];
  readonly errors: readonly IrErrorSpec[];
  readonly tck?: IrTckSuite;
  readonly diagnostics: readonly string[];
}
