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
  IrRefType,
  IrTaggedUnionModel,
  IrType,
  IrTypeVisitor,
  IrUnionType,
} from '../ir.mts';
import { toCamelCase, toPascalCase } from '../normalizer.mts';
import type {
  CodegenOptions,
  EmitterContext,
  GeneratedArtifactBundle,
  GeneratedFile,
  LanguageTarget,
} from '../target.mts';

const SWIFT_KEYWORDS = new Set([
  'associatedtype',
  'class',
  'deinit',
  'enum',
  'extension',
  'fileprivate',
  'func',
  'import',
  'init',
  'inout',
  'internal',
  'let',
  'open',
  'operator',
  'private',
  'precedencegroup',
  'protocol',
  'public',
  'rethrows',
  'static',
  'struct',
  'subscript',
  'typealias',
  'var',
  'break',
  'case',
  'catch',
  'continue',
  'default',
  'defer',
  'do',
  'else',
  'fallthrough',
  'for',
  'guard',
  'if',
  'in',
  'repeat',
  'return',
  'throw',
  'switch',
  'where',
  'while',
  'as',
  'any',
  'Any',
  'false',
  'is',
  'nil',
  'self',
  'Self',
  'super',
  'throws',
  'true',
  'try',
  'Type',
  'Protocol',
  'actor',
  'async',
  'await',
  'some',
  'nonisolated',
  'isolated',
]);

function swiftEscapeIdent(ident: string): string {
  return SWIFT_KEYWORDS.has(ident) ? `\`${ident}\`` : ident;
}

function toSwiftPropertyName(name: string): string {
  const camel = toCamelCase(name);
  const safe = camel.length === 0 ? 'value' : /^[0-9]/.test(camel) ? `f${camel}` : camel;
  return swiftEscapeIdent(safe);
}

function toSwiftCaseName(val: string, used: Set<string>): string {
  const cleaned = val.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  let base = toCamelCase(cleaned || 'value');
  if (!base || /^[0-9]/.test(base)) {
    base = `v${base || '0'}`;
  }
  let candidate = base;
  let n = 2;
  while (used.has(candidate)) {
    candidate = `${base}${n}`;
    n += 1;
  }
  used.add(candidate);
  return swiftEscapeIdent(candidate);
}

function swiftLit(val: string): string {
  return JSON.stringify(val);
}

export function swiftPackageName(slug: string, packageName?: string): string {
  if (packageName && /^[A-Za-z][A-Za-z0-9_]*$/.test(packageName)) {
    return packageName;
  }
  const p = toPascalCase(slug.replace(/^@/, '').replace(/[^a-zA-Z0-9]+/g, ' '));
  return p ? `Spi${p}` : 'SpiContract';
}

class SwiftTypeRenderer implements IrTypeVisitor<string> {
  visitPrimitive(type: IrPrimitiveType): string {
    switch (type.primitive) {
      case 'string':
        return 'String';
      case 'number':
        return 'Double';
      case 'integer':
        return 'Int64';
      case 'boolean':
        return 'Bool';
      case 'null':
      case 'unknown':
        return 'SpiJsonValue';
    }
  }

  visitRef(type: IrRefType): string {
    return type.name;
  }

  visitList(type: IrListType): string {
    return `[${visitIrType(type.elementType, this)}]`;
  }

  visitMap(type: IrMapType): string {
    return `[String: ${visitIrType(type.valueType, this)}]`;
  }

  visitNullable(type: IrNullableType): string {
    const inner = visitIrType(type.innerType, this);
    return inner.endsWith('?') ? inner : `${inner}?`;
  }

  visitUnion(_type: IrUnionType): string {
    return 'SpiJsonValue';
  }

  visitInlineStruct(_type: IrInlineStructType): string {
    return '[String: SpiJsonValue]';
  }

  visitInlineEnum(_type: IrInlineEnumType): string {
    return 'String';
  }
}

const SWIFT_TYPE_RENDERER = new SwiftTypeRenderer();

export function renderSwiftType(type: IrType): string {
  return visitIrType(type, SWIFT_TYPE_RENDERER);
}

function renderSwiftStructFieldType(type: IrType, required: boolean, ctx: EmitterContext): string {
  const base = ctx.renderType(type);
  if (required) return base;
  return base.endsWith('?') ? base : `${base}?`;
}

function renderSwiftFieldValidator(expr: string, type: IrType, pathExpr: string, indent: string, depth = 0): string[] {
  const lines: string[] = [];
  switch (type.kind) {
    case 'primitive': {
      switch (type.primitive) {
        case 'string':
          lines.push(`${indent}if case .string = ${expr} {} else { errors.append("\\(${pathExpr}): expected string") }`);
          break;
        case 'number':
          lines.push(`${indent}if !${expr}.isNumber { errors.append("\\(${pathExpr}): expected number") }`);
          break;
        case 'integer':
          lines.push(`${indent}if !${expr}.isInteger { errors.append("\\(${pathExpr}): expected integer") }`);
          break;
        case 'boolean':
          lines.push(`${indent}if case .bool = ${expr} {} else { errors.append("\\(${pathExpr}): expected boolean") }`);
          break;
        case 'null':
          lines.push(`${indent}if case .null = ${expr} {} else { errors.append("\\(${pathExpr}): expected null") }`);
          break;
        case 'unknown':
          break;
      }
      return lines;
    }
    case 'ref':
      lines.push(`${indent}errors.append(contentsOf: validate${type.name}(${expr}, path: ${pathExpr}))`);
      return lines;
    case 'list': {
      const arrVar = `arr${depth}`;
      const idxVar = `idx${depth}`;
      const itemVar = `item${depth}`;
      const itemLines = renderSwiftFieldValidator(itemVar, type.elementType, `"\\(${pathExpr})[\\(${idxVar})]"`, `${indent}        `, depth + 1);
      if (itemLines.length > 0) {
        lines.push(`${indent}if case let .array(${arrVar}) = ${expr} {`);
        lines.push(`${indent}    for (${idxVar}, ${itemVar}) in ${arrVar}.enumerated() {`);
        lines.push(...itemLines);
        lines.push(`${indent}    }`);
        lines.push(`${indent}} else {`);
        lines.push(`${indent}    errors.append("\\(${pathExpr}): expected array")`);
        lines.push(`${indent}}`);
      } else {
        lines.push(`${indent}if case .array = ${expr} {} else { errors.append("\\(${pathExpr}): expected array") }`);
      }
      return lines;
    }
    case 'map': {
      const mapVar = `mp${depth}`;
      const kVar = `k${depth}`;
      const vVar = `v${depth}`;
      const valLines = renderSwiftFieldValidator(vVar, type.valueType, `"\\(${pathExpr}).\\(${kVar})"`, `${indent}        `, depth + 1);
      if (valLines.length > 0) {
        lines.push(`${indent}if case let .object(${mapVar}) = ${expr} {`);
        lines.push(`${indent}    for (${kVar}, ${vVar}) in ${mapVar} {`);
        lines.push(...valLines);
        lines.push(`${indent}    }`);
        lines.push(`${indent}} else {`);
        lines.push(`${indent}    errors.append("\\(${pathExpr}): expected object map")`);
        lines.push(`${indent}}`);
      } else {
        lines.push(`${indent}if case .object = ${expr} {} else { errors.append("\\(${pathExpr}): expected object map") }`);
      }
      return lines;
    }
    case 'nullable': {
      const innerLines = renderSwiftFieldValidator(expr, type.innerType, pathExpr, `${indent}    `, depth + 1);
      if (innerLines.length > 0) {
        lines.push(`${indent}if ${expr} != .null {`);
        lines.push(...innerLines);
        lines.push(`${indent}}`);
      }
      return lines;
    }
    case 'inline-enum': {
      if (type.open) {
        lines.push(`${indent}if case .string = ${expr} {} else { errors.append("\\(${pathExpr}): expected string") }`);
      } else {
        const vals = type.values.map((v) => swiftLit(v)).join(', ');
        lines.push(`${indent}if case let .string(s) = ${expr}, [${vals}].contains(s) {} else {`);
        lines.push(`${indent}    errors.append("\\(${pathExpr}): expected one of [${type.values.join(', ')}]")`);
        lines.push(`${indent}}`);
      }
      return lines;
    }
    case 'union':
    case 'inline-struct':
      return lines;
  }
}

export function renderSwiftKernel(): string {
  const exist = 'any';
  return String.raw`// Auto-generated Zero-Dependency Harness SPI Runtime Kernel (Swift 6, Foundation-only).
// Supports: Option C SemVer, 6-tier DI binding resolution, NDJSON framing, fail-fast-deny pipeline,
// isolated collection aggregation, injectable SpiTransport (static, state, exec), and stdio exec provider loop.
import Foundation
#if canImport(Glibc)
import Glibc
#elseif canImport(Darwin)
import Darwin
#endif

public let spiVersion = "0.2"

// MARK: - Strictly-Typed Sendable JSON Value

public enum SpiJsonValue: Codable, Equatable, Sendable {
    case null
    case bool(Bool)
    case int(Int64)
    case double(Double)
    case string(String)
    case array([SpiJsonValue])
    case object([String: SpiJsonValue])

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let b = try? container.decode(Bool.self) {
            self = .bool(b)
        } else if let i = try? container.decode(Int64.self) {
            self = .int(i)
        } else if let d = try? container.decode(Double.self) {
            self = .double(d)
        } else if let s = try? container.decode(String.self) {
            self = .string(s)
        } else if let a = try? container.decode([SpiJsonValue].self) {
            self = .array(a)
        } else if let o = try? container.decode([String: SpiJsonValue].self) {
            self = .object(o)
        } else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unsupported JSON value")
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null: try container.encodeNil()
        case let .bool(b): try container.encode(b)
        case let .int(i): try container.encode(i)
        case let .double(d): try container.encode(d)
        case let .string(s): try container.encode(s)
        case let .array(a): try container.encode(a)
        case let .object(o): try container.encode(o)
        }
    }

    public var isNumber: Bool {
        switch self {
        case .int: return true
        case let .double(d): return d.isFinite
        default: return false
        }
    }

    public var isInteger: Bool {
        switch self {
        case .int: return true
        case let .double(d): return d.isFinite && d.rounded(.towardZero) == d
        default: return false
        }
    }

    public var objectValue: [String: SpiJsonValue]? {
        if case let .object(o) = self { return o }
        return nil
    }

    public static func fromEncodable<T: Encodable>(_ value: T) throws -> SpiJsonValue {
        let data = try JSONEncoder().encode(value)
        return try JSONDecoder().decode(SpiJsonValue.self, from: data)
    }

    public func decode<T: Decodable>(_ type: T.Type) throws -> T {
        let data = try JSONEncoder().encode(self)
        return try JSONDecoder().decode(type, from: data)
    }
}

// MARK: - Wire Envelopes & Errors

public struct SpiProviderError: Error, Codable, Equatable, Sendable, LocalizedError {
    public let code: String
    public let message: String
    public let retryable: Bool?

    public init(code: String, message: String, retryable: Bool? = nil) {
        self.code = code
        self.message = message
        self.retryable = retryable
    }

    public var errorDescription: String? {
        "[\(code)] \(message)"
    }
}

public struct SpiWireRequest: Codable, Equatable, Sendable {
    public let spi: String
    public let id: String
    public let contract: String?
    public let op: String
    public let params: [String: SpiJsonValue]?

    public init(spi: String = spiVersion, id: String, contract: String? = nil, op: String, params: [String: SpiJsonValue]? = nil) {
        self.spi = spi
        self.id = id
        self.contract = contract
        self.op = op
        self.params = params
    }
}

public struct SpiWireResponse: Codable, Equatable, Sendable {
    public let spi: String
    public let id: String
    public let ok: Bool
    public let provider: String?
    public let result: SpiJsonValue?
    public let error: SpiProviderError?

    public init(
        spi: String = spiVersion,
        id: String,
        ok: Bool,
        provider: String? = nil,
        result: SpiJsonValue? = nil,
        error: SpiProviderError? = nil
    ) {
        self.spi = spi
        self.id = id
        self.ok = ok
        self.provider = provider
        self.result = result
        self.error = error
    }
}

// MARK: - Option C SemVer

public struct SpiParsedSemver: Equatable, Sendable {
    public let major: Int
    public let minor: Int
    public let patch: Int
    public let prerelease: [String]
    public let build: String
}

public enum SpiSemver {
    public static func parse(_ raw: String) -> SpiParsedSemver? {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.hasPrefix("v") { s.removeFirst() }
        let buildParts = s.split(separator: "+", maxSplits: 1, omittingEmptySubsequences: false)
        let build = buildParts.count == 2 ? String(buildParts[1]) : ""
        let mainAndPre = String(buildParts[0])
        let preParts = mainAndPre.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
        let coreParts = preParts[0].split(separator: ".", omittingEmptySubsequences: false)
        guard coreParts.count == 3 else { return nil }
        for part in coreParts {
            if part.isEmpty || (part.count > 1 && part.hasPrefix("0")) { return nil }
            if !part.allSatisfy(\.isASCII) || !part.allSatisfy(\.isNumber) { return nil }
        }
        guard let major = Int(coreParts[0]), let minor = Int(coreParts[1]), let patch = Int(coreParts[2]) else {
            return nil
        }
        var prerelease: [String] = []
        if preParts.count == 2 {
            let preStr = String(preParts[1])
            if preStr.isEmpty { return nil }
            let ids = preStr.split(separator: ".", omittingEmptySubsequences: false)
            for id in ids {
                if id.isEmpty { return nil }
                if id.allSatisfy(\.isNumber) && id.count > 1 && id.hasPrefix("0") { return nil }
                prerelease.append(String(id))
            }
        }
        return SpiParsedSemver(major: major, minor: minor, patch: patch, prerelease: prerelease, build: build)
    }

    public static func compare(_ a: String, _ b: String) -> Int {
        guard let pa = parse(a), let pb = parse(b) else {
            return a < b ? -1 : (a > b ? 1 : 0)
        }
        if pa.major != pb.major { return pa.major < pb.major ? -1 : 1 }
        if pa.minor != pb.minor { return pa.minor < pb.minor ? -1 : 1 }
        if pa.patch != pb.patch { return pa.patch < pb.patch ? -1 : 1 }
        if pa.prerelease.isEmpty && pb.prerelease.isEmpty { return 0 }
        if pa.prerelease.isEmpty { return 1 }
        if pb.prerelease.isEmpty { return -1 }
        let count = max(pa.prerelease.count, pb.prerelease.count)
        for i in 0..<count {
            if i >= pa.prerelease.count { return -1 }
            if i >= pb.prerelease.count { return 1 }
            let ia = pa.prerelease[i]
            let ib = pb.prerelease[i]
            if ia == ib { continue }
            let aNum = !ia.isEmpty && ia.allSatisfy(\.isNumber)
            let bNum = !ib.isEmpty && ib.allSatisfy(\.isNumber)
            if aNum && bNum {
                let na = Int(ia) ?? 0
                let nb = Int(ib) ?? 0
                if na != nb { return na < nb ? -1 : 1 }
            } else if aNum {
                return -1
            } else if bNum {
                return 1
            } else {
                return ia < ib ? -1 : 1
            }
        }
        return 0
    }

    public static func epoch(_ version: String) -> String? {
        guard let p = parse(version) else { return nil }
        return p.major == 0 ? "0.\(p.minor)" : "\(p.major)"
    }

    public static func contractChannelEpoch(_ contractId: String) -> String? {
        guard let atIdx = contractId.lastIndex(of: "@") else { return nil }
        let chan = String(contractId[contractId.index(after: atIdx)...])
        if chan.isEmpty { return nil }
        let parts = chan.split(separator: ".", omittingEmptySubsequences: false)
        if parts.count == 1 {
            guard let m = Int(parts[0]), m >= 1, !parts[0].hasPrefix("0") else { return nil }
            return String(parts[0])
        }
        if parts.count == 2 && parts[0] == "0" {
            let minorStr = parts[1]
            guard !minorStr.isEmpty, minorStr.allSatisfy(\.isNumber),
                  !(minorStr.count > 1 && minorStr.hasPrefix("0")) else { return nil }
            return "0.\(minorStr)"
        }
        return nil
    }

    public static func contractVersionMatchesChannel(contractId: String, version: String) -> Bool {
        guard let expected = contractChannelEpoch(contractId), let actual = epoch(version) else {
            return false
        }
        return expected == actual
    }

    private struct Comparator {
        let op: String
        let target: SpiParsedSemver
    }

    private static func isWildcard(_ s: String?) -> Bool {
        guard let s, !s.isEmpty else { return true }
        return s == "*" || s == "x" || s == "X"
    }

    private static func parsePartial(_ raw: String) -> (major: Int?, minor: Int?, patch: Int?, pre: [String])? {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.hasPrefix("v") { s.removeFirst() }
        let noBuild = String(s.split(separator: "+", maxSplits: 1, omittingEmptySubsequences: false)[0])
        let preSplit = noBuild.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
        let pre: [String] = preSplit.count == 2 ? preSplit[1].split(separator: ".").map(String.init) : []
        let core = preSplit[0].split(separator: ".", omittingEmptySubsequences: false).map(String.init)
        guard !core.isEmpty && core.count <= 3 else { return nil }
        let mStr = core[0]
        let nStr = core.count > 1 ? core[1] : nil
        let pStr = core.count > 2 ? core[2] : nil
        let major: Int? = isWildcard(mStr) ? nil : Int(mStr)
        if !isWildcard(mStr) && major == nil { return nil }
        let minor: Int? = isWildcard(nStr) ? nil : Int(nStr!)
        if let nStr, !isWildcard(nStr), minor == nil { return nil }
        let patch: Int? = isWildcard(pStr) ? nil : Int(pStr!)
        if let pStr, !isWildcard(pStr), patch == nil { return nil }
        return (major, minor, patch, pre)
    }

    private static func expandToken(_ token: String) -> [Comparator]? {
        let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty || trimmed == "*" || trimmed == "x" || trimmed == "X" { return [] }
        let ops = ["<=", ">=", "<", ">", "=", "^", "~"]
        var op = ""
        var body = trimmed
        for candidate in ops {
            if trimmed.hasPrefix(candidate) {
                op = candidate
                body = String(trimmed.dropFirst(candidate.count))
                break
            }
        }
        guard let part = parsePartial(body) else { return nil }
        let maj = part.major ?? 0
        let minV = part.minor ?? 0
        let pat = part.patch ?? 0
        let lower = SpiParsedSemver(major: maj, minor: minV, patch: pat, prerelease: part.pre, build: "")

        if op == "^" {
            guard part.major != nil else { return [] }
            let upper: SpiParsedSemver
            if maj > 0 {
                upper = SpiParsedSemver(major: maj + 1, minor: 0, patch: 0, prerelease: [], build: "")
            } else if part.minor != nil && minV > 0 {
                upper = SpiParsedSemver(major: 0, minor: minV + 1, patch: 0, prerelease: [], build: "")
            } else if part.patch != nil {
                upper = SpiParsedSemver(major: 0, minor: 0, patch: pat + 1, prerelease: [], build: "")
            } else if part.minor != nil {
                upper = SpiParsedSemver(major: 0, minor: 1, patch: 0, prerelease: [], build: "")
            } else {
                upper = SpiParsedSemver(major: 1, minor: 0, patch: 0, prerelease: [], build: "")
            }
            return [Comparator(op: ">=", target: lower), Comparator(op: "<", target: upper)]
        }
        if op == "~" {
            guard part.major != nil else { return [] }
            let upper: SpiParsedSemver
            if part.minor == nil {
                upper = SpiParsedSemver(major: maj + 1, minor: 0, patch: 0, prerelease: [], build: "")
            } else {
                upper = SpiParsedSemver(major: maj, minor: minV + 1, patch: 0, prerelease: [], build: "")
            }
            return [Comparator(op: ">=", target: lower), Comparator(op: "<", target: upper)]
        }
        if op.isEmpty || op == "=" {
            if part.major == nil { return [] }
            if part.minor == nil {
                return [
                    Comparator(op: ">=", target: lower),
                    Comparator(op: "<", target: SpiParsedSemver(major: maj + 1, minor: 0, patch: 0, prerelease: [], build: "")),
                ]
            }
            if part.patch == nil {
                return [
                    Comparator(op: ">=", target: lower),
                    Comparator(op: "<", target: SpiParsedSemver(major: maj, minor: minV + 1, patch: 0, prerelease: [], build: "")),
                ]
            }
            return [Comparator(op: "=", target: lower)]
        }
        return [Comparator(op: op, target: lower)]
    }

    private static func compareParsed(_ a: SpiParsedSemver, _ b: SpiParsedSemver) -> Int {
        if a.major != b.major { return a.major < b.major ? -1 : 1 }
        if a.minor != b.minor { return a.minor < b.minor ? -1 : 1 }
        if a.patch != b.patch { return a.patch < b.patch ? -1 : 1 }
        if a.prerelease.isEmpty && b.prerelease.isEmpty { return 0 }
        if a.prerelease.isEmpty { return 1 }
        if b.prerelease.isEmpty { return -1 }
        let count = max(a.prerelease.count, b.prerelease.count)
        for i in 0..<count {
            if i >= a.prerelease.count { return -1 }
            if i >= b.prerelease.count { return 1 }
            let ia = a.prerelease[i]
            let ib = b.prerelease[i]
            if ia == ib { continue }
            let aNum = !ia.isEmpty && ia.allSatisfy(\.isNumber)
            let bNum = !ib.isEmpty && ib.allSatisfy(\.isNumber)
            if aNum && bNum {
                let na = Int(ia) ?? 0
                let nb = Int(ib) ?? 0
                if na != nb { return na < nb ? -1 : 1 }
            } else if aNum {
                return -1
            } else if bNum {
                return 1
            } else {
                return ia < ib ? -1 : 1
            }
        }
        return 0
    }

    private static func evalComparator(_ v: SpiParsedSemver, _ c: Comparator) -> Bool {
        let cmp = compareParsed(v, c.target)
        switch c.op {
        case "=": return cmp == 0
        case ">": return cmp > 0
        case ">=": return cmp >= 0
        case "<": return cmp < 0
        case "<=": return cmp <= 0
        default: return false
        }
    }

    public static func satisfies(_ version: String, range: String, includePrerelease: Bool = false) -> Bool {
        guard let v = parse(version) else { return false }
        let trimmed = range.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty || trimmed == "*" {
            return includePrerelease || v.prerelease.isEmpty
        }
        let orSets = trimmed.components(separatedBy: "||")
        for orSet in orSets {
            let tokens = orSet.split(whereSeparator: \.isWhitespace).map(String.init)
            var comparators: [Comparator] = []
            var valid = true
            for tok in tokens {
                guard let expanded = expandToken(tok) else {
                    valid = false
                    break
                }
                comparators.append(contentsOf: expanded)
            }
            if !valid { continue }
            var allMatch = true
            for comp in comparators {
                if !evalComparator(v, comp) {
                    allMatch = false
                    break
                }
            }
            if !allMatch { continue }
            if !v.prerelease.isEmpty && !includePrerelease {
                let hasSameTuplePre = comparators.contains { c in
                    !c.target.prerelease.isEmpty
                        && c.target.major == v.major
                        && c.target.minor == v.minor
                        && c.target.patch == v.patch
                }
                if !hasSameTuplePre { continue }
            }
            return true
        }
        return false
    }
}

// MARK: - Descriptors, Bindings & 6-Tier DI Container

public struct SpiExecConfig: Codable, Equatable, Sendable {
    public let command: String
    public let args: [String]?
    public let timeoutMs: Int?

    public init(command: String, args: [String]? = nil, timeoutMs: Int? = nil) {
        self.command = command
        self.args = args
        self.timeoutMs = timeoutMs
    }
}

public struct SpiStateConfig: Codable, Equatable, Sendable {
    public let path: String

    public init(path: String) {
        self.path = path
    }
}

public struct SpiHealthConfig: Codable, Equatable, Sendable {
    public let mode: String
    public let path: String?

    public init(mode: String, path: String? = nil) {
        self.mode = mode
        self.path = path
    }
}

public struct SpiProviderDescriptor: Codable, Equatable, Sendable {
    public let spiVersion: String?
    public let contract: String
    public let contractVersion: String
    public let id: String
    public let enabled: Bool?
    public let priority: Int?
    public let features: [String]?
    public let transport: String
    public let staticPayload: SpiJsonValue?
    public let state: SpiStateConfig?
    public let exec: SpiExecConfig?
    public let health: SpiHealthConfig?

    public enum CodingKeys: String, CodingKey {
        case spiVersion, contract, contractVersion, id, enabled, priority, features, transport
        case staticPayload = "static"
        case state, exec, health
    }

    public var isEnabled: Bool { enabled ?? true }
    public var effectivePriority: Int { priority ?? 100 }
    public var effectiveFeatures: [String] { features ?? [] }
}

public struct SpiBindingEntry: Codable, Equatable, Sendable {
    public let provider: String?
    public let preferred: [String]?
    public let contractRange: String?
    public let order: [String]?
    public let disabled: [String]?
}

public struct SpiWorkspaceBindingsFile: Codable, Equatable, Sendable {
    public let spiVersion: String?
    public let bindings: [String: SpiBindingEntry]?
}

public struct SpiUserBindingsFile: Codable, Equatable, Sendable {
    public let spiVersion: String?
    public let contracts: [String: SpiBindingEntry]?
}

public struct SpiSelectionPlan: Equatable, Sendable {
    public let contract: String
    public let cardinality: String
    public let tier: String
    public let directive: String
    public let selected: [SpiProviderDescriptor]
}

// MARK: - Injectable Transport Layer

public protocol SpiTransport: Sendable {
    func invoke(descriptor: SpiProviderDescriptor, op: String, params: [String: SpiJsonValue]) throws -> SpiWireResponse
}

public struct SpiDefaultTransport: SpiTransport {
    public let timeoutSeconds: TimeInterval
    public let maxOutputBytes: Int
    public let executableVerifier: (@Sendable (URL) -> Bool)?

    public init(
        timeoutSeconds: TimeInterval = 15,
        maxOutputBytes: Int = 4 * 1024 * 1024,
        executableVerifier: (@Sendable (URL) -> Bool)? = nil
    ) {
        self.timeoutSeconds = timeoutSeconds
        self.maxOutputBytes = maxOutputBytes
        self.executableVerifier = executableVerifier
    }

    public func invoke(descriptor: SpiProviderDescriptor, op: String, params: [String: SpiJsonValue]) throws -> SpiWireResponse {
        let reqId = UUID().uuidString
        switch descriptor.transport {
        case "static":
            let result = descriptor.staticPayload ?? .object([:])
            return SpiWireResponse(spi: spiVersion, id: reqId, ok: true, provider: descriptor.id, result: result)
        case "state":
            guard let statePath = descriptor.state?.path, !statePath.isEmpty else {
                throw SpiProviderError(code: "UNAVAILABLE", message: "Missing state.path on descriptor \(descriptor.id)")
            }
            let data = try Data(contentsOf: URL(fileURLWithPath: statePath))
            let parsed = try JSONDecoder().decode(SpiJsonValue.self, from: data)
            return SpiWireResponse(spi: spiVersion, id: reqId, ok: true, provider: descriptor.id, result: parsed)
        case "exec":
            #if os(macOS) || os(Linux)
            guard let execCfg = descriptor.exec, !execCfg.command.isEmpty else {
                throw SpiProviderError(code: "UNAVAILABLE", message: "Missing exec.command on descriptor \(descriptor.id)")
            }
            return try invokeExec(descriptor: descriptor, execCfg: execCfg, reqId: reqId, op: op, params: params)
            #else
            throw SpiProviderError(code: "UNAVAILABLE", message: "exec transport is unavailable on this platform")
            #endif
        default:
            throw SpiProviderError(code: "UNAVAILABLE", message: "Unsupported transport \(descriptor.transport)")
        }
    }

    #if os(macOS) || os(Linux)
    private func resolveExecutable(_ cmd: String) -> URL? {
        if cmd.contains("/") {
            let url = URL(fileURLWithPath: cmd)
            return FileManager.default.isExecutableFile(atPath: url.path) ? url : nil
        }
        let pathEnv = ProcessInfo.processInfo.environment["PATH"] ?? "/usr/bin:/bin"
        for dir in pathEnv.split(separator: ":", omittingEmptySubsequences: false) {
            let url = URL(fileURLWithPath: String(dir), isDirectory: true).appendingPathComponent(cmd)
            if FileManager.default.isExecutableFile(atPath: url.path) {
                return url
            }
        }
        return nil
    }

    private func invokeExec(
        descriptor: SpiProviderDescriptor,
        execCfg: SpiExecConfig,
        reqId: String,
        op: String,
        params: [String: SpiJsonValue]
    ) throws -> SpiWireResponse {
        guard let execURL = resolveExecutable(execCfg.command) else {
            throw SpiProviderError(code: "UNAVAILABLE", message: "Executable not found: \(execCfg.command)")
        }
        if let verifier = executableVerifier, !verifier(execURL) {
            throw SpiProviderError(code: "PERMISSION_DENIED", message: "Executable failed host verification: \(execURL.path)")
        }
        let req = SpiWireRequest(spi: spiVersion, id: reqId, contract: descriptor.contract, op: op, params: params)
        let reqData = try JSONEncoder().encode(req) + Data([0x0A])

        let proc = Process()
        proc.executableURL = execURL
        proc.arguments = execCfg.args ?? []
        let stdinPipe = Pipe()
        let stdoutPipe = Pipe()
        let stderrPipe = Pipe()
        proc.standardInput = stdinPipe
        proc.standardOutput = stdoutPipe
        proc.standardError = stderrPipe
        try proc.run()
        try stdinPipe.fileHandleForWriting.write(contentsOf: reqData)
        try stdinPipe.fileHandleForWriting.close()

        let handles = [stdoutPipe.fileHandleForReading, stderrPipe.fileHandleForReading]
        var streams = handles.map { pollfd(fd: $0.fileDescriptor, events: Int16(POLLIN), revents: 0) }
        var stdoutData = Data()
        var stderrData = Data()
        let deadline = Date().addingTimeInterval(execCfg.timeoutMs.map { TimeInterval($0) / 1000.0 } ?? timeoutSeconds)

        while streams.contains(where: { $0.fd >= 0 }) {
            let remainingMs = max(1, Int32(deadline.timeIntervalSinceNow * 1000))
            if deadline.timeIntervalSinceNow <= 0 {
                proc.terminate()
                proc.waitUntilExit()
                throw SpiProviderError(code: "TIMEOUT", message: "Provider \(descriptor.id) timed out", retryable: true)
            }
            let rc = poll(&streams, nfds_t(handles.count), remainingMs)
            if rc == 0 {
                continue
            }
            if rc < 0 {
                if errno == EINTR { continue }
                proc.terminate()
                proc.waitUntilExit()
                throw SpiProviderError(code: "TRANSPORT_ERROR", message: "poll failed with errno \(errno)")
            }
            for idx in streams.indices where streams[idx].revents != 0 {
                let chunk = handles[idx].availableData
                if chunk.isEmpty {
                    streams[idx].fd = -1
                } else if idx == 0 {
                    if stdoutData.count + chunk.count > maxOutputBytes {
                        proc.terminate()
                        proc.waitUntilExit()
                        throw SpiProviderError(code: "TRANSPORT_ERROR", message: "Provider output exceeded \(maxOutputBytes) bytes")
                    }
                    stdoutData.append(chunk)
                } else {
                    stderrData.append(chunk)
                }
            }
        }
        proc.waitUntilExit()
        let raw = String(decoding: stdoutData, as: UTF8.self)
        let responses = try SpiNdjson.parseResponses(raw)
        if let first = responses.first {
            return first
        }
        let diag = String(decoding: stderrData, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        throw SpiProviderError(code: "TRANSPORT_ERROR", message: diag.isEmpty ? "Empty response from provider \(descriptor.id)" : diag)
    }
    #endif
}

// MARK: - Container

public struct SpiContainer: Sendable {
    public let spiHome: String
    public let workspaceRoot: String
    public let env: [String: String]
    public let transport: ${exist} SpiTransport

    public init(
        spiHome: String? = nil,
        workspaceRoot: String? = nil,
        env: [String: String] = ProcessInfo.processInfo.environment,
        transport: ${exist} SpiTransport = SpiDefaultTransport()
    ) {
        let home = env["HOME"] ?? FileManager.default.homeDirectoryForCurrentUser.path
        self.spiHome = spiHome ?? env["HARNESS_SPI_HOME"] ?? URL(fileURLWithPath: home).appendingPathComponent(".config/harness-spi").path
        self.workspaceRoot = workspaceRoot ?? FileManager.default.currentDirectoryPath
        self.env = env
        self.transport = transport
    }

    public static func contractToEnvVar(_ contract: String) -> String {
        let upper = contract.uppercased()
        var out = ""
        var prevUnderscore = false
        for ch in upper {
            if ch.isASCII && (ch.isLetter || ch.isNumber) {
                out.append(ch)
                prevUnderscore = false
            } else if !prevUnderscore {
                out.append("_")
                prevUnderscore = true
            }
        }
        let trimmed = out.trimmingCharacters(in: CharacterSet(charactersIn: "_"))
        return "HARNESS_SPI_\(trimmed)_PROVIDER"
    }

    public static func contractDirName(_ contract: String) -> String {
        contract.replacingOccurrences(of: "/", with: "__")
    }

    private func loadDescriptors(contract: String) -> [(descriptor: SpiProviderDescriptor, file: String)] {
        let dir = URL(fileURLWithPath: spiHome)
            .appendingPathComponent("providers")
            .appendingPathComponent(Self.contractDirName(contract))
        guard let entries = try? FileManager.default.contentsOfDirectory(atPath: dir.path) else {
            return []
        }
        var results: [(SpiProviderDescriptor, String)] = []
        let decoder = JSONDecoder()
        for name in entries.sorted() where name.hasSuffix(".json") {
            let fileURL = dir.appendingPathComponent(name)
            guard let data = try? Data(contentsOf: fileURL),
                  let desc = try? decoder.decode(SpiProviderDescriptor.self, from: data) else {
                continue
            }
            results.append((desc, fileURL.path))
        }
        return results
    }

    private func descriptorPermissionsOk(_ desc: SpiProviderDescriptor, file: String) -> Bool {
        if desc.transport != "exec" { return true }
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: file),
              let posix = attrs[.posixPermissions] as? NSNumber else {
            return false
        }
        return (posix.intValue & 0o022) == 0
    }

    private func descriptorHealthOk(_ desc: SpiProviderDescriptor) -> Bool {
        guard let health = desc.health else { return true }
        if health.mode == "file-exists", let p = health.path {
            return FileManager.default.fileExists(atPath: p)
        }
        return true
    }

    private func loadWorkspaceBinding(_ contract: String) -> SpiBindingEntry? {
        let file = URL(fileURLWithPath: workspaceRoot).appendingPathComponent(".harness-spi.json")
        guard let data = try? Data(contentsOf: file),
              let parsed = try? JSONDecoder().decode(SpiWorkspaceBindingsFile.self, from: data) else {
            return nil
        }
        return parsed.bindings?[contract]
    }

    private func loadUserBinding(_ contract: String) -> SpiBindingEntry? {
        let file = URL(fileURLWithPath: spiHome).appendingPathComponent("bindings.json")
        guard let data = try? Data(contentsOf: file),
              let parsed = try? JSONDecoder().decode(SpiUserBindingsFile.self, from: data) else {
            return nil
        }
        return parsed.contracts?[contract]
    }

    private static func sortEligible(_ list: [SpiProviderDescriptor]) -> [SpiProviderDescriptor] {
        list.sorted { a, b in
            if a.effectivePriority != b.effectivePriority {
                return a.effectivePriority > b.effectivePriority
            }
            let cmp = SpiSemver.compare(a.contractVersion, b.contractVersion)
            if cmp != 0 { return cmp > 0 }
            return a.id < b.id
        }
    }

    public func resolve(
        contract: String,
        cardinality: String = "singleton",
        contractRange: String? = nil,
        requiredFeatures: [String] = []
    ) -> SpiSelectionPlan {
        let wsBinding = loadWorkspaceBinding(contract)
        let userBinding = loadUserBinding(contract)

        var disabledIds = Set<String>()
        if let d = wsBinding?.disabled { disabledIds.formUnion(d) }
        if let d = userBinding?.disabled { disabledIds.formUnion(d) }

        let effectiveRange = contractRange ?? wsBinding?.contractRange ?? userBinding?.contractRange

        let raw = loadDescriptors(contract: contract)
        let eligible = Self.sortEligible(raw.compactMap { item -> SpiProviderDescriptor? in
            let d = item.descriptor
            guard d.contract == contract, d.isEnabled, !disabledIds.contains(d.id) else { return nil }
            guard SpiSemver.contractVersionMatchesChannel(contractId: contract, version: d.contractVersion) else { return nil }
            if let r = effectiveRange, !r.isEmpty, !SpiSemver.satisfies(d.contractVersion, range: r) { return nil }
            for f in requiredFeatures where !d.effectiveFeatures.contains(f) { return nil }
            guard descriptorPermissionsOk(d, file: item.file), descriptorHealthOk(d) else { return nil }
            return d
        })
        let byId = Dictionary(uniqueKeysWithValues: eligible.map { ($0.id, $0) })

        // Tier 1: Env var
        let envKey = Self.contractToEnvVar(contract)
        if let envVal = env[envKey]?.trimmingCharacters(in: .whitespacesAndNewlines), !envVal.isEmpty {
            if envVal == "builtin" || envVal == "none" {
                return SpiSelectionPlan(contract: contract, cardinality: cardinality, tier: "env", directive: envVal, selected: [])
            }
            if cardinality == "singleton" {
                if let match = byId[envVal] {
                    return SpiSelectionPlan(contract: contract, cardinality: cardinality, tier: "env", directive: envVal, selected: [match])
                }
            } else {
                let ordered = envVal.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.compactMap { byId[$0] }
                if !ordered.isEmpty {
                    let seen = Set(ordered.map(\.id))
                    let rest = eligible.filter { !seen.contains($0.id) }
                    let all = ordered + rest
                    return SpiSelectionPlan(contract: contract, cardinality: cardinality, tier: "env", directive: all.map(\.id).joined(separator: ","), selected: all)
                }
            }
        }

        // Tier 2: Workspace binding
        if let ws = wsBinding {
            if cardinality == "singleton" {
                var prefs = ws.preferred ?? []
                if let p = ws.provider, !p.isEmpty { prefs.insert(p, at: 0) }
                for pid in prefs {
                    if pid == "builtin" {
                        return SpiSelectionPlan(contract: contract, cardinality: cardinality, tier: "workspace", directive: "builtin", selected: [])
                    }
                    if let match = byId[pid] {
                        return SpiSelectionPlan(contract: contract, cardinality: cardinality, tier: "workspace", directive: pid, selected: [match])
                    }
                }
            } else if let order = ws.order, !order.isEmpty {
                let ordered = order.compactMap { byId[$0] }
                let seen = Set(ordered.map(\.id))
                let rest = eligible.filter { !seen.contains($0.id) }
                let all = ordered + rest
                if !all.isEmpty {
                    return SpiSelectionPlan(contract: contract, cardinality: cardinality, tier: "workspace", directive: all.map(\.id).joined(separator: ","), selected: all)
                }
            }
        }

        // Tier 3: User binding
        if let ub = userBinding {
            if cardinality == "singleton", let pid = ub.provider, !pid.isEmpty {
                if pid == "builtin" {
                    return SpiSelectionPlan(contract: contract, cardinality: cardinality, tier: "user-binding", directive: "builtin", selected: [])
                }
                if let match = byId[pid] {
                    return SpiSelectionPlan(contract: contract, cardinality: cardinality, tier: "user-binding", directive: pid, selected: [match])
                }
            } else if cardinality != "singleton", let order = ub.order, !order.isEmpty {
                let ordered = order.compactMap { byId[$0] }
                let seen = Set(ordered.map(\.id))
                let rest = eligible.filter { !seen.contains($0.id) }
                let all = ordered + rest
                if !all.isEmpty {
                    return SpiSelectionPlan(contract: contract, cardinality: cardinality, tier: "user-binding", directive: all.map(\.id).joined(separator: ","), selected: all)
                }
            }
        }

        // Tier 4: Auto-priority
        if !eligible.isEmpty {
            if cardinality == "singleton" {
                let first = eligible[0]
                return SpiSelectionPlan(contract: contract, cardinality: cardinality, tier: "auto-priority", directive: first.id, selected: [first])
            }
            return SpiSelectionPlan(contract: contract, cardinality: cardinality, tier: "auto-priority", directive: eligible.map(\.id).joined(separator: ","), selected: eligible)
        }

        // Tier 5: Builtin fallback
        return SpiSelectionPlan(contract: contract, cardinality: cardinality, tier: "fallback", directive: "builtin", selected: [])
    }

    public func invokeSingleton(
        contract: String,
        op: String,
        params: [String: SpiJsonValue] = [:],
        contractRange: String? = nil,
        requiredFeatures: [String] = []
    ) throws -> SpiWireResponse {
        let plan = resolve(contract: contract, cardinality: "singleton", contractRange: contractRange, requiredFeatures: requiredFeatures)
        guard let provider = plan.selected.first else {
            throw SpiProviderError(code: "UNAVAILABLE", message: "No eligible provider for \(contract)")
        }
        return try transport.invoke(descriptor: provider, op: op, params: params)
    }
}

// MARK: - NDJSON Framing

public enum SpiNdjson {
    public static func parseResponses(_ rawChunk: String) throws -> [SpiWireResponse] {
        let decoder = JSONDecoder()
        var out: [SpiWireResponse] = []
        for line in rawChunk.split(whereSeparator: \.isNewline) {
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty { continue }
            let resp = try decoder.decode(SpiWireResponse.self, from: Data(trimmed.utf8))
            out.append(resp)
        }
        return out
    }
}

// MARK: - Pipeline & Collection Strategies

public struct SpiPipelineStage: Codable, Equatable, Sendable {
    public let id: String
    public let ok: Bool
    public let decision: String?
    public let reason: String?
    public let ruleId: String?
    public let errorCode: String?
    public let errorMessage: String?
}

public struct SpiPipelineResult: Equatable, Sendable {
    public let shortCircuited: Bool
    public let decision: String
    public let executedCount: Int
    public let failClosed: Bool
}

public enum SpiPipeline {
    public static func executeFailFastDeny(stages: [SpiPipelineStage], failMode: String = "fail-closed") -> SpiPipelineResult {
        var decision = "allow"
        var executed = 0
        for stage in stages {
            executed += 1
            if !stage.ok {
                if failMode == "fail-closed" {
                    return SpiPipelineResult(shortCircuited: true, decision: "deny", executedCount: executed, failClosed: true)
                }
                continue
            }
            if stage.decision == "deny" {
                return SpiPipelineResult(shortCircuited: true, decision: "deny", executedCount: executed, failClosed: false)
            }
            if stage.decision == "ask" && decision == "allow" {
                decision = "ask"
            }
        }
        return SpiPipelineResult(shortCircuited: false, decision: decision, executedCount: executed, failClosed: false)
    }
}

public struct SpiCollectionContributor: Codable, Equatable, Sendable {
    public let id: String
    public let ok: Bool
    public let items: [String]?
    public let errorCode: String?
}

public struct SpiCollectionResult: Equatable, Sendable {
    public let ok: Bool
    public let successIds: [String]
    public let errorIds: [String]
}

public enum SpiCollection {
    public static func executeIsolated(contributors: [SpiCollectionContributor]) -> SpiCollectionResult {
        var successIds: [String] = []
        var errorIds: [String] = []
        for c in contributors {
            if c.ok {
                successIds.append(c.id)
            } else {
                errorIds.append(c.id)
            }
        }
        return SpiCollectionResult(ok: !successIds.isEmpty || errorIds.isEmpty, successIds: successIds, errorIds: errorIds)
    }
}

// MARK: - Stdio Exec Provider Loop

public typealias SpiOpHandler = @Sendable ([String: SpiJsonValue]) throws -> SpiJsonValue

public enum SpiExecProvider {
    public static func runStdio(providerId: String, handlers: [String: SpiOpHandler]) {
        let decoder = JSONDecoder()
        let encoder = JSONEncoder()
        while let line = readLine() {
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty { continue }
            let resp: SpiWireResponse
            do {
                let req = try decoder.decode(SpiWireRequest.self, from: Data(trimmed.utf8))
                if req.op == "spi.ping" {
                    resp = SpiWireResponse(spi: spiVersion, id: req.id, ok: true, provider: providerId, result: .object(["pong": .bool(true)]))
                } else if let handler = handlers[req.op] {
                    do {
                        let result = try handler(req.params ?? [:])
                        resp = SpiWireResponse(spi: spiVersion, id: req.id, ok: true, provider: providerId, result: result)
                    } catch let err as SpiProviderError {
                        resp = SpiWireResponse(spi: spiVersion, id: req.id, ok: false, provider: providerId, error: err)
                    } catch {
                        resp = SpiWireResponse(
                            spi: spiVersion,
                            id: req.id,
                            ok: false,
                            provider: providerId,
                            error: SpiProviderError(code: "INTERNAL", message: error.localizedDescription)
                        )
                    }
                } else {
                    resp = SpiWireResponse(
                        spi: spiVersion,
                        id: req.id,
                        ok: false,
                        provider: providerId,
                        error: SpiProviderError(code: "UNSUPPORTED_OP", message: "Unsupported operation \"\(req.op)\"")
                    )
                }
            } catch {
                resp = SpiWireResponse(
                    spi: spiVersion,
                    id: "parse-error",
                    ok: false,
                    provider: providerId,
                    error: SpiProviderError(code: "INVALID_REQUEST", message: "Invalid JSON request")
                )
            }
            if let data = try? encoder.encode(resp) {
                FileHandle.standardOutput.write(data + Data([0x0A]))
            }
        }
    }
}
`;
}

export class SwiftTarget implements LanguageTarget {
  readonly id = 'swift';
  readonly displayName = 'Swift 6 (Foundation)';
  readonly fileExtension = '.swift';

  private pkg(ir: ContractIR, options: CodegenOptions): string {
    return swiftPackageName(ir.contract.slug, options.packageName);
  }

  mapPrimitive(type: IrPrimitiveType): string {
    return SWIFT_TYPE_RENDERER.visitPrimitive(type);
  }

  emitStruct(model: IrNamedStructModel, ctx: EmitterContext): string {
    const lines: string[] = [];
    if (model.description) lines.push(`/// ${model.description}`);
    lines.push(`public struct ${model.name}: Codable, Equatable, Sendable {`);
    if (model.fields.length === 0) {
      lines.push('    public init() {}');
      lines.push('}');
      return lines.join('\n');
    }

    const usedNames = new Set<string>();
    const fieldSpecs = model.fields.map((f) => {
      let prop = toSwiftPropertyName(f.name);
      const rawProp = prop.replace(/`/g, '');
      if (usedNames.has(rawProp)) {
        let n = 2;
        while (usedNames.has(`${rawProp}${n}`)) n += 1;
        prop = swiftEscapeIdent(`${rawProp}${n}`);
      }
      usedNames.add(prop.replace(/`/g, ''));
      const swiftType = renderSwiftStructFieldType(f.type, f.required, ctx);
      return { field: f, prop, swiftType };
    });

    for (const s of fieldSpecs) {
      if (s.field.description) lines.push(`    /// ${s.field.description}`);
      lines.push(`    public let ${s.prop}: ${s.swiftType}`);
    }
    lines.push('');

    const initParams = fieldSpecs.map((s) =>
      s.swiftType.endsWith('?') ? `${s.prop}: ${s.swiftType} = nil` : `${s.prop}: ${s.swiftType}`,
    );
    lines.push(`    public init(${initParams.join(', ')}) {`);
    for (const s of fieldSpecs) {
      lines.push(`        self.${s.prop} = ${s.prop}`);
    }
    lines.push('    }');
    lines.push('');

    lines.push('    public enum CodingKeys: String, CodingKey {');
    for (const s of fieldSpecs) {
      const rawProp = s.prop.replace(/`/g, '');
      if (rawProp === s.field.name) {
        lines.push(`        case ${s.prop}`);
      } else {
        lines.push(`        case ${s.prop} = ${swiftLit(s.field.name)}`);
      }
    }
    lines.push('    }');
    lines.push('}');
    return lines.join('\n');
  }

  emitClosedEnum(model: IrClosedEnumModel): string {
    const lines: string[] = [];
    if (model.description) lines.push(`/// ${model.description}`);
    lines.push(`public enum ${model.name}: String, Codable, CaseIterable, Equatable, Sendable {`);
    const used = new Set<string>();
    for (const v of model.values) {
      const caseName = toSwiftCaseName(v, used);
      const rawCase = caseName.replace(/`/g, '');
      if (rawCase === v) {
        lines.push(`    case ${caseName}`);
      } else {
        lines.push(`    case ${caseName} = ${swiftLit(v)}`);
      }
    }
    const vals = model.values.map((v) => swiftLit(v)).join(', ');
    lines.push('');
    lines.push(`    public static let allRawValues: [String] = [${vals}]`);
    lines.push('}');
    return lines.join('\n');
  }

  emitOpenEnum(model: IrOpenEnumModel): string {
    const lines: string[] = [];
    if (model.description) lines.push(`/// ${model.description}`);
    lines.push(`public struct ${model.name}: RawRepresentable, Codable, Hashable, Equatable, Sendable {`);
    lines.push('    public let rawValue: String');
    lines.push('');
    lines.push('    public init(rawValue: String) {');
    lines.push('        self.rawValue = rawValue');
    lines.push('    }');
    lines.push('');
    lines.push('    public init(from decoder: Decoder) throws {');
    lines.push('        let container = try decoder.singleValueContainer()');
    lines.push('        self.rawValue = try container.decode(String.self)');
    lines.push('    }');
    lines.push('');
    lines.push('    public func encode(to encoder: Encoder) throws {');
    lines.push('        var container = encoder.singleValueContainer()');
    lines.push('        try container.encode(rawValue)');
    lines.push('    }');
    lines.push('');
    const used = new Set<string>(['rawValue', 'knownValues']);
    for (const v of model.values) {
      const constName = toSwiftCaseName(v, used);
      lines.push(`    public static let ${constName} = ${model.name}(rawValue: ${swiftLit(v)})`);
    }
    const vals = model.values.map((v) => swiftLit(v)).join(', ');
    lines.push(`    public static let knownValues: [String] = [${vals}]`);
    lines.push('}');
    return lines.join('\n');
  }

  emitTaggedUnion(model: IrTaggedUnionModel, _ctx: EmitterContext): string {
    const lines: string[] = [];
    if (model.description) lines.push(`/// ${model.description}`);
    lines.push(`public typealias ${model.name} = SpiJsonValue`);
    return lines.join('\n');
  }

  emitValidator(model: IrModel): string {
    const fn = `validate${model.name}`;
    const lines: string[] = [];
    if (model.kind === 'closed-enum') {
      const vals = model.values.map((v) => swiftLit(v)).join(', ');
      lines.push(`public func ${fn}(_ value: SpiJsonValue, path: String = "$") -> [String] {`);
      lines.push(`    guard case let .string(s) = value, [${vals}].contains(s) else {`);
      lines.push(`        return ["\\(path): expected one of [${model.values.join(', ')}]"]`);
      lines.push('    }');
      lines.push('    return []');
      lines.push('}');
      return lines.join('\n');
    }
    if (model.kind === 'open-enum') {
      lines.push(`public func ${fn}(_ value: SpiJsonValue, path: String = "$") -> [String] {`);
      lines.push('    guard case .string = value else {');
      lines.push('        return ["\\(path): expected string"]');
      lines.push('    }');
      lines.push('    return []');
      lines.push('}');
      return lines.join('\n');
    }
    if (model.kind === 'tagged-union') {
      lines.push(`public func ${fn}(_ value: SpiJsonValue, path: String = "$") -> [String] {`);
      lines.push('    guard case .object = value else {');
      lines.push('        return ["\\(path): expected object"]');
      lines.push('    }');
      lines.push('    return []');
      lines.push('}');
      return lines.join('\n');
    }

    lines.push(`public func ${fn}(_ value: SpiJsonValue, path: String = "$") -> [String] {`);
    lines.push('    guard case let .object(m) = value else {');
    lines.push('        return ["\\(path): expected object"]');
    lines.push('    }');
    if (model.fields.length === 0 && !(model.additionalProperties && typeof model.additionalProperties === 'object')) {
      lines.push('    _ = m');
      lines.push('    return []');
      lines.push('}');
      return lines.join('\n');
    }
    lines.push('    var errors: [String] = []');
    for (const f of model.fields) {
      const k = swiftLit(f.name);
      lines.push(`    if let v = m[${k}] {`);
      if (f.required && f.type.kind !== 'nullable') {
        const innerLines = renderSwiftFieldValidator('v', f.type, `"\\(path).${f.name}"`, '        ');
        if (innerLines.length > 0) {
          lines.push(...innerLines);
        } else {
          lines.push('        _ = v');
        }
      } else {
        const inner = f.type.kind === 'nullable' ? f.type.innerType : f.type;
        const innerLines = renderSwiftFieldValidator('v', inner, `"\\(path).${f.name}"`, '            ');
        if (innerLines.length > 0) {
          lines.push('        if v != .null {');
          lines.push(...innerLines);
          lines.push('        }');
        } else {
          lines.push('        _ = v');
        }
      }
      if (f.required) {
        lines.push('    } else {');
        lines.push(`        errors.append("\\(path): missing required property ${f.name}")`);
      }
      lines.push('    }');
    }
    if (model.additionalProperties && typeof model.additionalProperties === 'object') {
      const known = model.fields.map((f) => swiftLit(f.name)).join(', ');
      lines.push(`    let known: Set<String> = [${known}]`);
      lines.push('    for (k, v) in m where !known.contains(k) {');
      const addLines = renderSwiftFieldValidator('v', model.additionalProperties, '"\\(path).\\(k)"', '        ');
      if (addLines.length > 0) {
        lines.push(...addLines);
      } else {
        lines.push('        _ = v');
      }
      lines.push('    }');
    }
    lines.push('    return errors');
    lines.push('}');
    return lines.join('\n');
  }

  emitModelsFile(ir: ContractIR, ctx: EmitterContext): string {
    const p = ir.contract.pascalName;
    const header = ctx.options.headerComment ?? `// Auto-generated Swift 6 models for ${ir.contract.id} (v${ir.contract.version}).`;
    const parts: string[] = [
      header,
      'import Foundation',
      '',
      `public enum ${p}Metadata {`,
      `    public static let contractId = ${swiftLit(ir.contract.id)}`,
      `    public static let contractVersion = ${swiftLit(ir.contract.version)}`,
      '}',
      '',
    ];
    for (const model of ir.models) {
      if (model.kind === 'named-struct') parts.push(this.emitStruct(model, ctx), '');
      else if (model.kind === 'closed-enum') parts.push(this.emitClosedEnum(model), '');
      else if (model.kind === 'open-enum') parts.push(this.emitOpenEnum(model), '');
      else if (model.kind === 'tagged-union') parts.push(this.emitTaggedUnion(model, ctx), '');
    }
    return parts.join('\n');
  }

  emitValidatorsFile(ir: ContractIR, ctx: EmitterContext): string {
    const header = ctx.options.headerComment ?? `// Auto-generated Swift 6 validators for ${ir.contract.id} (v${ir.contract.version}).`;
    const lines: string[] = [header, 'import Foundation', ''];
    const emitted = new Set<string>();
    for (const model of ir.models) {
      emitted.add(`validate${model.name}`);
      lines.push(this.emitValidator(model), '');
    }
    for (const op of ir.operations) {
      const paramsFn = `validate${ir.contract.pascalName}${op.pascalName}Params`;
      if (!emitted.has(paramsFn)) {
        emitted.add(paramsFn);
        lines.push(`public func ${paramsFn}(_ value: SpiJsonValue, path: String = "$") -> [String] {`);
        if (op.paramsModelName) {
          lines.push(`    return validate${op.paramsModelName}(value, path: path)`);
        } else {
          const innerLines = renderSwiftFieldValidator('value', op.paramsType, 'path', '    ');
          if (innerLines.length > 0) {
            lines.push('    var errors: [String] = []');
            lines.push(...innerLines);
            lines.push('    return errors');
          } else {
            lines.push('    return []');
          }
        }
        lines.push('}', '');
      }
      const resultFn = `validate${ir.contract.pascalName}${op.pascalName}Result`;
      if (!emitted.has(resultFn)) {
        emitted.add(resultFn);
        lines.push(`public func ${resultFn}(_ value: SpiJsonValue, path: String = "$") -> [String] {`);
        if (op.resultModelName) {
          lines.push(`    return validate${op.resultModelName}(value, path: path)`);
        } else {
          const innerLines = renderSwiftFieldValidator('value', op.resultType, 'path', '    ');
          if (innerLines.length > 0) {
            lines.push('    var errors: [String] = []');
            lines.push(...innerLines);
            lines.push('    return errors');
          } else {
            lines.push('    return []');
          }
        }
        lines.push('}', '');
      }
    }
    return lines.join('\n');
  }

  emitConsumerPort(ir: ContractIR, ctx: EmitterContext): string {
    const p = ir.contract.pascalName;
    const header = ctx.options.headerComment ?? `// Auto-generated Swift 6 consumer port & client for ${ir.contract.id}.`;
    const lines: string[] = [
      header,
      'import Foundation',
      '',
      `public protocol ${p}TransportInvoker: Sendable {`,
      '    func invoke(op: String, params: [String: SpiJsonValue]) throws -> SpiWireResponse',
      '}',
      '',
      `public struct Spi${p}Invoker: ${p}TransportInvoker {`,
      '    public let container: SpiContainer',
      '    public let contractRange: String?',
      '    public let requiredFeatures: [String]',
      '',
      '    public init(',
      '        container: SpiContainer = SpiContainer(),',
      '        contractRange: String? = nil,',
      '        requiredFeatures: [String] = []',
      '    ) {',
      '        self.container = container',
      '        self.contractRange = contractRange',
      '        self.requiredFeatures = requiredFeatures',
      '    }',
      '',
      '    public func invoke(op: String, params: [String: SpiJsonValue]) throws -> SpiWireResponse {',
      `        try container.invokeSingleton(contract: ${p}Metadata.contractId, op: op, params: params, contractRange: contractRange, requiredFeatures: requiredFeatures)`,
      '    }',
      '}',
      '',
      `public struct ${p}Client: Sendable {`,
      `    public let invoker: ${'any'} ${p}TransportInvoker`,
      '',
      `    public init(invoker: ${'any'} ${p}TransportInvoker = Spi${p}Invoker()) {`,
      '        self.invoker = invoker',
      '    }',
      '',
      '    public func invoke(op: String, params: [String: SpiJsonValue] = [:]) throws -> SpiWireResponse {',
      '        try invoker.invoke(op: op, params: params)',
      '    }',
      '',
    ];

    for (const op of ir.operations) {
      const opMethod = swiftEscapeIdent(toCamelCase(op.name));
      const typedMethod = swiftEscapeIdent(`${toCamelCase(op.name)}Typed`);
      const paramsType = ctx.renderType(op.paramsType);
      const resultType = ctx.renderType(op.resultType);
      if (op.summary) lines.push(`    /// ${op.summary}`);
      lines.push(`    public func ${opMethod}(params: [String: SpiJsonValue] = [:]) throws -> SpiWireResponse {`);
      lines.push(`        try invoke(op: ${swiftLit(op.name)}, params: params)`);
      lines.push('    }', '');

      if (op.summary) lines.push(`    /// ${op.summary} (typed params + schema-validated result)`);
      lines.push(`    public func ${typedMethod}(_ params: ${paramsType}) throws -> ${resultType} {`);
      lines.push('        let encoded = try SpiJsonValue.fromEncodable(params)');
      lines.push('        guard case let .object(paramMap) = encoded else {');
      lines.push(`            throw SpiProviderError(code: "INVALID_PARAMS", message: "Params for ${op.name} must encode to a JSON object")`);
      lines.push('        }');
      lines.push(`        let resp = try invoke(op: ${swiftLit(op.name)}, params: paramMap)`);
      lines.push('        guard resp.ok else {');
      lines.push(`            throw resp.error ?? SpiProviderError(code: "INTERNAL", message: "Operation ${op.name} failed")`);
      lines.push('        }');
      lines.push('        let rawResult = resp.result ?? .null');
      lines.push(`        let errs = validate${p}${op.pascalName}Result(rawResult, path: "result")`);
      lines.push('        if !errs.isEmpty {');
      lines.push('            throw SpiProviderError(code: "SCHEMA_MISMATCH", message: errs.joined(separator: "; "))');
      lines.push('        }');
      lines.push(`        return try rawResult.decode(${resultType}.self)`);
      lines.push('    }', '');
    }

    lines.push('}');
    return lines.join('\n');
  }

  emitProviderBase(ir: ContractIR, ctx: EmitterContext): string {
    const p = ir.contract.pascalName;
    const header = ctx.options.headerComment ?? `// Auto-generated Swift 6 provider base for ${ir.contract.id} (v${ir.contract.version}).`;
    const lines: string[] = [
      header,
      'import Foundation',
      '',
      `public struct ${p}TypedHandlers: Sendable {`,
    ];
    for (const op of ir.operations) {
      const prop = swiftEscapeIdent(toCamelCase(op.name));
      const paramsType = ctx.renderType(op.paramsType);
      const resultType = ctx.renderType(op.resultType);
      lines.push(`    public let ${prop}: (@Sendable (${paramsType}) throws -> ${resultType})?`);
    }
    if (ir.operations.length > 0) {
      lines.push('');
      const initParams = ir.operations.map((op) => {
        const prop = swiftEscapeIdent(toCamelCase(op.name));
        const paramsType = ctx.renderType(op.paramsType);
        const resultType = ctx.renderType(op.resultType);
        return `${prop}: (@Sendable (${paramsType}) throws -> ${resultType})? = nil`;
      });
      lines.push(`    public init(${initParams.join(', ')}) {`);
      for (const op of ir.operations) {
        const prop = swiftEscapeIdent(toCamelCase(op.name));
        lines.push(`        self.${prop} = ${prop}`);
      }
      lines.push('    }');
    } else {
      lines.push('    public init() {}');
    }
    lines.push('}', '');

    lines.push(
      `public final class ${p}ProviderBase: Sendable {`,
      '    public let handlers: [String: SpiOpHandler]',
      '',
      '    public init(handlers: [String: SpiOpHandler] = [:]) {',
      '        self.handlers = handlers',
      '    }',
      '',
      `    public static func typed(_ typedHandlers: ${p}TypedHandlers) -> ${p}ProviderBase {`,
      '        var map: [String: SpiOpHandler] = [:]',
    );
    for (const op of ir.operations) {
      const prop = swiftEscapeIdent(toCamelCase(op.name));
      const paramsType = ctx.renderType(op.paramsType);
      lines.push(`        if let fn = typedHandlers.${prop} {`);
      lines.push(`            map[${swiftLit(op.name)}] = { params in`);
      lines.push('                let raw = SpiJsonValue.object(params)');
      lines.push(`                let errs = validate${p}${op.pascalName}Params(raw, path: "params")`);
      lines.push('                if !errs.isEmpty {');
      lines.push('                    throw SpiProviderError(code: "INVALID_PARAMS", message: errs.joined(separator: "; "))');
      lines.push('                }');
      lines.push(`                let typedParams = try raw.decode(${paramsType}.self)`);
      lines.push('                let result = try fn(typedParams)');
      lines.push('                return try SpiJsonValue.fromEncodable(result)');
      lines.push('            }');
      lines.push('        }');
    }
    lines.push(
      `        return ${p}ProviderBase(handlers: map)`,
      '    }',
      '',
      '    public func handle(op: String, params: [String: SpiJsonValue] = [:]) throws -> SpiJsonValue {',
      '        guard let fn = handlers[op] else {',
      '            throw SpiProviderError(code: "UNSUPPORTED_OP", message: "Unsupported operation \\"\\(op)\\"")',
      '        }',
      '        return try fn(params)',
      '    }',
      '',
      '    public func runStdio(providerId: String) {',
      '        SpiExecProvider.runStdio(providerId: providerId, handlers: handlers)',
      '    }',
      '',
      `    public func asInvoker() -> any ${p}TransportInvoker {`,
      `        Direct${p}ProviderInvoker(provider: self)`,
      '    }',
      '}',
      '',
      `private struct Direct${p}ProviderInvoker: ${p}TransportInvoker {`,
      `    let provider: ${p}ProviderBase`,
      '',
      '    func invoke(op: String, params: [String: SpiJsonValue]) throws -> SpiWireResponse {',
      '        do {',
      '            let result = try provider.handle(op: op, params: params)',
      '            return SpiWireResponse(spi: spiVersion, id: "direct", ok: true, provider: "direct", result: result)',
      '        } catch let err as SpiProviderError {',
      '            return SpiWireResponse(spi: spiVersion, id: "direct", ok: false, provider: "direct", error: err)',
      '        } catch {',
      '            return SpiWireResponse(spi: spiVersion, id: "direct", ok: false, provider: "direct", error: SpiProviderError(code: "INTERNAL", message: error.localizedDescription))',
      '        }',
      '    }',
      '}',
      '',
    );
    return lines.join('\n');
  }

  emitMockDouble(ir: ContractIR, ctx: EmitterContext): string {
    const p = ir.contract.pascalName;
    const header = ctx.options.headerComment ?? `// Auto-generated Swift 6 mock provider seeded from TCK fixtures for ${ir.contract.id}.`;
    const fixtures = (ir.tck?.fixtures ?? []).map((f) => ({
      id: f.id,
      op: f.op,
      params: f.params,
      expectOk: f.expectOk,
      result: f.result ?? null,
      errorCode: f.errorCode ?? '',
      errorMessage: f.errorMessage ?? '',
    }));
    const lines: string[] = [
      header,
      'import Foundation',
      '',
      `public struct ${p}MockFixture: Codable, Equatable, Sendable {`,
      '    public let id: String',
      '    public let op: String',
      '    public let params: [String: SpiJsonValue]',
      '    public let expectOk: Bool',
      '    public let result: SpiJsonValue?',
      '    public let errorCode: String',
      '    public let errorMessage: String',
      '}',
      '',
      `public let ${toCamelCase(p)}FixturesJson = ${swiftLit(JSON.stringify(fixtures))}`,
      '',
      `public final class Mock${p}Provider: @unchecked Sendable {`,
      `    public let fixtures: [${p}MockFixture]`,
      '    private let lock = NSLock()',
      '    private var overrides: [String: SpiOpHandler] = [:]',
      '',
      '    public init() {',
      `        let data = Data(${toCamelCase(p)}FixturesJson.utf8)`,
      `        self.fixtures = (try? JSONDecoder().decode([${p}MockFixture].self, from: data)) ?? []`,
      '    }',
      '',
      '    @discardableResult',
      `    public func withHandler(op: String, handler: @escaping SpiOpHandler) -> Mock${p}Provider {`,
      '        lock.lock()',
      '        overrides[op] = handler',
      '        lock.unlock()',
      '        return self',
      '    }',
      '',
      '    public func handle(op: String, params: [String: SpiJsonValue] = [:]) throws -> SpiJsonValue {',
      '        lock.lock()',
      '        let overrideFn = overrides[op]',
      '        lock.unlock()',
      '        if let overrideFn {',
      '            return try overrideFn(params)',
      '        }',
      `        var fallback: ${p}MockFixture?`,
      '        for fix in fixtures where fix.op == op {',
      '            if fallback == nil { fallback = fix }',
      '            if fix.params == params {',
      '                fallback = fix',
      '                break',
      '            }',
      '        }',
      '        if let fix = fallback {',
      '            if !fix.expectOk {',
      '                let code = fix.errorCode.isEmpty ? "INTERNAL" : fix.errorCode',
      '                throw SpiProviderError(code: code, message: fix.errorMessage)',
      '            }',
      '            return fix.result ?? .null',
      '        }',
      '        throw SpiProviderError(code: "UNSUPPORTED_OP", message: "No mock fixture or handler for op \\"\\(op)\\"")',
      '    }',
      '',
      '    public func handlers() -> [String: SpiOpHandler] {',
      '        var out: [String: SpiOpHandler] = [:]',
      '        for fix in fixtures {',
      '            let opName = fix.op',
      '            out[opName] = { [self] params in try self.handle(op: opName, params: params) }',
      '        }',
      '        lock.lock()',
      '        let overrideOps = Array(overrides.keys)',
      '        lock.unlock()',
      '        for opName in overrideOps {',
      '            out[opName] = { [self] params in try self.handle(op: opName, params: params) }',
      '        }',
      '        return out',
      '    }',
      '',
      '    public func runStdio(providerId: String) {',
      '        SpiExecProvider.runStdio(providerId: providerId, handlers: handlers())',
      '    }',
      '',
      `    public func asInvoker() -> any ${p}TransportInvoker {`,
      `        DirectMock${p}Invoker(mock: self)`,
      '    }',
      '}',
      '',
      `private struct DirectMock${p}Invoker: ${p}TransportInvoker {`,
      `    let mock: Mock${p}Provider`,
      '',
      '    func invoke(op: String, params: [String: SpiJsonValue]) throws -> SpiWireResponse {',
      '        do {',
      '            let result = try mock.handle(op: op, params: params)',
      '            return SpiWireResponse(spi: spiVersion, id: "tck", ok: true, provider: "mock", result: result)',
      '        } catch let err as SpiProviderError {',
      '            return SpiWireResponse(spi: spiVersion, id: "tck", ok: false, provider: "mock", error: err)',
      '        }',
      '    }',
      '}',
      '',
    ];
    void ctx;
    return lines.join('\n');
  }

  emitTckSuite(ir: ContractIR, ctx: EmitterContext): string {
    const pkg = this.pkg(ir, ctx.options);
    const p = ir.contract.pascalName;
    const header = ctx.options.headerComment ?? `// Auto-generated Swift 6 XCTest TCK suite for ${ir.contract.id} (v${ir.contract.version}).`;
    const lines: string[] = [
      header,
      'import XCTest',
      `@testable import ${pkg}`,
      '',
      `final class ${p}ContractTests: XCTestCase {`,
      '    func testMockAndValidators() throws {',
      `        let mock = Mock${p}Provider()`,
      `        let client = ${p}Client(invoker: mock.asInvoker())`,
      '        let validators: [String: (SpiJsonValue, String) -> [String]] = [',
      ...ir.operations.map((op) => `            ${swiftLit(op.name)}: validate${p}${op.pascalName}Result,`),
      '        ]',
      '        for fix in mock.fixtures where fix.expectOk {',
      '            let resp = try client.invoke(op: fix.op, params: fix.params)',
      '            XCTAssertTrue(resp.ok, "fixture \\(fix.id) (\\(fix.op)) failed: \\(String(describing: resp.error))")',
      '            if let validate = validators[fix.op] {',
      '                let errs = validate(resp.result ?? .null, fix.op)',
      '                XCTAssertTrue(errs.isEmpty, "schema errors for \\(fix.op): \\(errs)")',
      '            }',
      '        }',
      '    }',
      '',
      '    func testUnknownOpUnsupported() {',
      `        let mock = Mock${p}Provider()`,
      '        XCTAssertThrowsError(try mock.handle(op: "__tck_nonexistent_op__", params: [:])) { error in',
      '            guard let spiErr = error as? SpiProviderError else {',
      '                XCTFail("Expected SpiProviderError, got \\(error)")',
      '                return',
      '            }',
      '            XCTAssertEqual(spiErr.code, "UNSUPPORTED_OP")',
      '        }',
      '    }',
      '}',
      '',
    ];
    return lines.join('\n');
  }

  emitManifest(ir: ContractIR, ctx: EmitterContext): GeneratedFile {
    const doc = {
      generator: 'harness-spi/codegen-core',
      target: this.id,
      irVersion: ir.irVersion,
      contract: ir.contract.id,
      contractVersion: ir.contract.version,
      modelsCount: ir.models.length,
      operationsCount: ir.operations.length,
      packageName: this.pkg(ir, ctx.options),
    };
    return {
      path: 'manifest.json',
      content: `${JSON.stringify(doc, null, 2)}\n`,
      kind: 'manifest',
    };
  }

  emitPackageSwift(ir: ContractIR, options: CodegenOptions): string {
    const pkg = this.pkg(ir, options);
    const includeTests = options.emitTests !== false;
    const targets: string[] = [`        .target(name: ${swiftLit(pkg)}),`];
    if (includeTests) {
      targets.push(`        .testTarget(name: ${swiftLit(`${pkg}Tests`)}, dependencies: [${swiftLit(pkg)}]),`);
    }
    return [
      '// swift-tools-version: 6.0',
      'import PackageDescription',
      '',
      'let package = Package(',
      `    name: ${swiftLit(pkg)},`,
      '    platforms: [.macOS(.v14)],',
      '    products: [',
      `        .library(name: ${swiftLit(pkg)}, targets: [${swiftLit(pkg)}]),`,
      '    ],',
      '    targets: [',
      ...targets,
      '    ],',
      '    swiftLanguageModes: [.v6]',
      ')',
      '',
    ].join('\n');
  }

  emitBundle(ir: ContractIR, options: CodegenOptions = {}): GeneratedArtifactBundle {
    const pkg = this.pkg(ir, options);
    const ctx: EmitterContext = { ir, options, renderType: renderSwiftType };
    const files: GeneratedFile[] = [
      { path: 'Package.swift', content: this.emitPackageSwift(ir, options), kind: 'manifest' },
      { path: `Sources/${pkg}/SpiKernel.swift`, content: renderSwiftKernel(), kind: 'kernel' },
      { path: `Sources/${pkg}/Models.swift`, content: this.emitModelsFile(ir, ctx), kind: 'models' },
      { path: `Sources/${pkg}/Validators.swift`, content: this.emitValidatorsFile(ir, ctx), kind: 'validators' },
      { path: `Sources/${pkg}/Client.swift`, content: this.emitConsumerPort(ir, ctx), kind: 'client' },
      { path: `Sources/${pkg}/Provider.swift`, content: this.emitProviderBase(ir, ctx), kind: 'provider' },
    ];
    if (options.emitMocks !== false) {
      files.push({ path: `Sources/${pkg}/Mock.swift`, content: this.emitMockDouble(ir, ctx), kind: 'mock' });
    }
    if (options.emitTests !== false) {
      files.push({ path: `Tests/${pkg}Tests/ContractTests.swift`, content: this.emitTckSuite(ir, ctx), kind: 'tck' });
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
