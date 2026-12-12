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
import type {
  CodegenOptions,
  EmitterContext,
  GeneratedArtifactBundle,
  GeneratedFile,
  LanguageTarget,
} from '../target.mts';

const PY_KEYWORDS = new Set<string>([
  'False',
  'None',
  'True',
  'and',
  'as',
  'assert',
  'async',
  'await',
  'break',
  'class',
  'continue',
  'def',
  'del',
  'elif',
  'else',
  'except',
  'finally',
  'for',
  'from',
  'global',
  'if',
  'import',
  'in',
  'is',
  'lambda',
  'nonlocal',
  'not',
  'or',
  'pass',
  'raise',
  'return',
  'try',
  'while',
  'with',
  'yield',
]);

export function toSnakeCase(input: string): string {
  const spaced = input
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
  return spaced || 'unnamed';
}

function toPyFieldName(name: string): string {
  const snake = toSnakeCase(name);
  const safe = /^[0-9]/.test(snake) ? `f_${snake}` : snake;
  return PY_KEYWORDS.has(safe) ? `${safe}_` : safe;
}

function toPyEnumMember(val: string): string {
  const cleaned = val
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
  const base = cleaned || 'VALUE';
  return /^[0-9]/.test(base) ? `V_${base}` : base;
}

class PyTypeRenderer implements IrTypeVisitor<string> {
  visitPrimitive(type: IrPrimitiveType): string {
    switch (type.primitive) {
      case 'string':
        return 'str';
      case 'number':
        return 'float';
      case 'integer':
        return 'int';
      case 'boolean':
        return 'bool';
      case 'null':
        return 'None';
      case 'unknown':
        return 'object';
    }
  }

  visitRef(type: IrRefType): string {
    return type.name;
  }

  visitList(type: IrListType): string {
    return `list[${visitIrType(type.elementType, this)}]`;
  }

  visitMap(type: IrMapType): string {
    return `dict[str, ${visitIrType(type.valueType, this)}]`;
  }

  visitNullable(type: IrNullableType): string {
    return `${visitIrType(type.innerType, this)} | None`;
  }

  visitUnion(type: IrUnionType): string {
    return type.variants.map((v) => visitIrType(v, this)).join(' | ');
  }

  visitInlineStruct(_type: IrInlineStructType): string {
    return 'dict[str, object]';
  }

  visitInlineEnum(_type: IrInlineEnumType): string {
    return 'str';
  }
}

const PY_TYPE_RENDERER = new PyTypeRenderer();

export function renderPyType(type: IrType): string {
  return visitIrType(type, PY_TYPE_RENDERER);
}

function pyLit(val: string): string {
  return JSON.stringify(val);
}

function renderPyFromDictExpr(
  rawExpr: string,
  type: IrType,
  modelsByName: ReadonlyMap<string, IrModel>,
): string {
  switch (type.kind) {
    case 'ref': {
      const target = modelsByName.get(type.name);
      if (target?.kind === 'named-struct') {
        return `(${target.name}.from_dict(${rawExpr}) if isinstance(${rawExpr}, dict) else ${rawExpr})`;
      }
      if (target?.kind === 'closed-enum') {
        const valuesConst = `${toSnakeCase(target.name).toUpperCase()}_VALUES`;
        return `(${target.name}(${rawExpr}) if isinstance(${rawExpr}, str) and ${rawExpr} in ${valuesConst} else ${rawExpr})`;
      }
      return rawExpr;
    }
    case 'nullable': {
      const inner = renderPyFromDictExpr(rawExpr, type.innerType, modelsByName);
      if (inner === rawExpr) return rawExpr;
      return `(None if ${rawExpr} is None else ${inner})`;
    }
    case 'list': {
      const itemExpr = renderPyFromDictExpr('_item', type.elementType, modelsByName);
      if (itemExpr === '_item') return rawExpr;
      return `([${itemExpr} for _item in ${rawExpr}] if isinstance(${rawExpr}, list) else ${rawExpr})`;
    }
    case 'map': {
      const valExpr = renderPyFromDictExpr('_val', type.valueType, modelsByName);
      if (valExpr === '_val') return rawExpr;
      return `({str(_k): ${valExpr} for _k, _val in ${rawExpr}.items()} if isinstance(${rawExpr}, dict) else ${rawExpr})`;
    }
    case 'primitive':
    case 'union':
    case 'inline-struct':
    case 'inline-enum':
      return rawExpr;
  }
}

function renderPyFieldValidator(expr: string, type: IrType, pathExpr: string, indent: string): string[] {
  const lines: string[] = [];
  switch (type.kind) {
    case 'primitive': {
      switch (type.primitive) {
        case 'string':
          lines.push(`${indent}if not isinstance(${expr}, str):`);
          lines.push(`${indent}    errors.append(f"{${pathExpr}}: expected str")`);
          break;
        case 'number':
          lines.push(`${indent}if isinstance(${expr}, bool) or not isinstance(${expr}, (int, float)):`);
          lines.push(`${indent}    errors.append(f"{${pathExpr}}: expected float")`);
          break;
        case 'integer':
          lines.push(`${indent}if isinstance(${expr}, bool) or not isinstance(${expr}, int):`);
          lines.push(`${indent}    errors.append(f"{${pathExpr}}: expected int")`);
          break;
        case 'boolean':
          lines.push(`${indent}if not isinstance(${expr}, bool):`);
          lines.push(`${indent}    errors.append(f"{${pathExpr}}: expected bool")`);
          break;
        case 'null':
          lines.push(`${indent}if ${expr} is not None:`);
          lines.push(`${indent}    errors.append(f"{${pathExpr}}: expected None")`);
          break;
        case 'unknown':
          break;
      }
      return lines;
    }
    case 'ref':
      lines.push(`${indent}errors.extend(validate_${toSnakeCase(type.name)}(${expr}, ${pathExpr}))`);
      return lines;
    case 'list': {
      lines.push(`${indent}if not isinstance(${expr}, list):`);
      lines.push(`${indent}    errors.append(f"{${pathExpr}}: expected list")`);
      const itemLines = renderPyFieldValidator('_item', type.elementType, `f"{${pathExpr}}[{_idx}]"`, `${indent}        `);
      if (itemLines.length > 0) {
        lines.push(`${indent}else:`);
        lines.push(`${indent}    for _idx, _item in enumerate(${expr}):`);
        lines.push(...itemLines);
      }
      return lines;
    }
    case 'map': {
      lines.push(`${indent}if not isinstance(${expr}, dict):`);
      lines.push(`${indent}    errors.append(f"{${pathExpr}}: expected dict")`);
      const valLines = renderPyFieldValidator('_v', type.valueType, `f"{${pathExpr}}.{_k}"`, `${indent}        `);
      if (valLines.length > 0) {
        lines.push(`${indent}else:`);
        lines.push(`${indent}    for _k, _v in ${expr}.items():`);
        lines.push(...valLines);
      }
      return lines;
    }
    case 'nullable': {
      const innerLines = renderPyFieldValidator(expr, type.innerType, pathExpr, `${indent}    `);
      if (innerLines.length > 0) {
        lines.push(`${indent}if ${expr} is not None:`);
        lines.push(...innerLines);
      }
      return lines;
    }
    case 'inline-enum': {
      if (type.open) {
        lines.push(`${indent}if not isinstance(${expr}, str):`);
        lines.push(`${indent}    errors.append(f"{${pathExpr}}: expected str")`);
      } else {
        const vals = type.values.map((v) => pyLit(v)).join(', ');
        lines.push(`${indent}if not isinstance(${expr}, str) or ${expr} not in (${vals},):`);
        lines.push(`${indent}    errors.append(f"{${pathExpr}}: expected one of (${type.values.join(', ')})")`);
      }
      return lines;
    }
    case 'union':
    case 'inline-struct':
      return lines;
  }
}

export function renderPythonKernel(): string {
  return `"""Harness SPI Tier-B Stdlib Kernel (Python 3.11+, zero external dependencies)."""
from __future__ import annotations

from dataclasses import dataclass, field
from functools import cmp_to_key
import json
import os
import pathlib
import re
import socket
import subprocess
import sys
import uuid
from typing import Callable

SPI_VERSION = "0.2"

_SEMVER_RE = re.compile(
    r"^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)"
    r"(?:-((?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*)"
    r"(?:\\.(?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?"
    r"(?:\\+([0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*))?$"
)
_PARTIAL_VER_RE = re.compile(
    r"^v?([0-9]+|x|X|\\*)(?:\\.([0-9]+|x|X|\\*)(?:\\.([0-9]+|x|X|\\*)"
    r"(?:-([0-9A-Za-z.-]+))?(?:\\+([0-9A-Za-z.-]+))?)?)?$"
)
_COMP_TOKEN_RE = re.compile(r"^(<=|>=|<|>|=|\\^|~)?(.+)$")
_EPOCH_RE = re.compile(r"^(?:([1-9]\\d*)|0\\.(0|[1-9]\\d*))$")


class SpiProviderError(Exception):
    def __init__(self, code: str, message: str, retryable: bool = False) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.retryable = retryable


@dataclass(frozen=True)
class ParsedSemver:
    major: int
    minor: int
    patch: int
    prerelease: tuple[str, ...] = ()
    build: tuple[str, ...] = ()
    raw: str = ""


@dataclass(frozen=True)
class _Comparator:
    op: str
    ver: ParsedSemver
    wildcard: bool = False


def parse_semver(raw: object) -> ParsedSemver | None:
    s = str(raw or "").strip()
    m = _SEMVER_RE.match(s)
    if not m:
        return None
    pre = tuple(m.group(4).split(".")) if m.group(4) else ()
    bld = tuple(m.group(5).split(".")) if m.group(5) else ()
    return ParsedSemver(int(m.group(1)), int(m.group(2)), int(m.group(3)), pre, bld, s)


def _compare_pre(a: tuple[str, ...], b: tuple[str, ...]) -> int:
    for i in range(max(len(a), len(b))):
        if i >= len(a):
            return -1
        if i >= len(b):
            return 1
        ai, bi = a[i], b[i]
        if ai == bi:
            continue
        a_num = ai.isdigit()
        b_num = bi.isdigit()
        if a_num and b_num:
            return -1 if int(ai) < int(bi) else 1
        if a_num:
            return -1
        if b_num:
            return 1
        return -1 if ai < bi else 1
    return 0


def compare_semver(a: str | ParsedSemver, b: str | ParsedSemver) -> int:
    pa = parse_semver(a) if isinstance(a, str) else a
    pb = parse_semver(b) if isinstance(b, str) else b
    if pa is None or pb is None:
        return 0
    if pa.major != pb.major:
        return -1 if pa.major < pb.major else 1
    if pa.minor != pb.minor:
        return -1 if pa.minor < pb.minor else 1
    if pa.patch != pb.patch:
        return -1 if pa.patch < pb.patch else 1
    if not pa.prerelease and not pb.prerelease:
        return 0
    if not pa.prerelease:
        return 1
    if not pb.prerelease:
        return -1
    return _compare_pre(pa.prerelease, pb.prerelease)


def semver_epoch(version: str | ParsedSemver) -> str | None:
    sv = parse_semver(version) if isinstance(version, str) else version
    if sv is None:
        return None
    return str(sv.major) if sv.major > 0 else f"0.{sv.minor}"


def parse_contract_epoch(contract_id: str) -> tuple[str, int, int | None] | None:
    s = str(contract_id or "").strip()
    at = s.rfind("@")
    if at <= 0:
        return None
    ep = s[at + 1 :]
    m = _EPOCH_RE.match(ep)
    if not m:
        return None
    if m.group(1) is not None:
        return (ep, int(m.group(1)), None)
    return (ep, 0, int(m.group(2)))


def channel_to_default_version(contract_id: str) -> str | None:
    ep = parse_contract_epoch(contract_id)
    if ep is None:
        return None
    _, maj, min_ = ep
    return f"{maj}.0.0" if maj > 0 else f"0.{min_}.0"


def contract_version_matches_channel(contract_id: str, version: str | ParsedSemver) -> bool:
    ep = parse_contract_epoch(contract_id)
    sv = parse_semver(version) if isinstance(version, str) else version
    if ep is None or sv is None:
        return False
    _, maj, min_ = ep
    if maj > 0:
        return sv.major == maj
    return sv.major == 0 and sv.minor == min_


def _is_wild(part: str | None) -> bool:
    return part in (None, "", "*", "x", "X")


def _parse_partial(raw: str) -> tuple[bool, bool, bool, int, int, int, tuple[str, ...]] | None:
    m = _PARTIAL_VER_RE.match(raw.strip())
    if not m:
        return None
    mw, nw, pw = _is_wild(m.group(1)), _is_wild(m.group(2)), _is_wild(m.group(3))
    pre = tuple(m.group(4).split(".")) if m.group(4) else ()
    return (
        mw,
        nw,
        pw,
        0 if mw else int(m.group(1)),
        0 if nw else int(m.group(2)),
        0 if pw else int(m.group(3)),
        pre,
    )


def _expand_token(token: str) -> list[_Comparator] | None:
    t = token.strip()
    if t in ("", "*", "x", "X"):
        return [_Comparator(">=", ParsedSemver(0, 0, 0), wildcard=True)]
    m = _COMP_TOKEN_RE.match(t)
    if not m:
        return None
    op = m.group(1) or "="
    p = _parse_partial(m.group(2))
    if p is None:
        return None
    mw, nw, pw, maj, min_, pat, pre = p
    if op == "^":
        if mw:
            return [_Comparator(">=", ParsedSemver(0, 0, 0), wildcard=True)]
        lower = ParsedSemver(maj, min_, pat, pre)
        if maj > 0:
            upper = ParsedSemver(maj + 1, 0, 0)
        elif not nw and min_ > 0:
            upper = ParsedSemver(0, min_ + 1, 0)
        elif not nw and not pw:
            upper = ParsedSemver(0, 0, pat + 1)
        elif not nw:
            upper = ParsedSemver(0, 1, 0)
        else:
            upper = ParsedSemver(1, 0, 0)
        return [_Comparator(">=", lower), _Comparator("<", upper)]
    if op == "~":
        if mw:
            return [_Comparator(">=", ParsedSemver(0, 0, 0), wildcard=True)]
        lower = ParsedSemver(maj, min_, pat, pre)
        upper = ParsedSemver(maj + 1, 0, 0) if nw else ParsedSemver(maj, min_ + 1, 0)
        return [_Comparator(">=", lower), _Comparator("<", upper)]
    if mw:
        return [_Comparator(">=", ParsedSemver(0, 0, 0), wildcard=True)] if op in ("=", ">=", "<=") else None
    if nw:
        if op == "=":
            return [_Comparator(">=", ParsedSemver(maj, 0, 0)), _Comparator("<", ParsedSemver(maj + 1, 0, 0))]
        if op == ">":
            return [_Comparator(">=", ParsedSemver(maj + 1, 0, 0))]
        if op == "<=":
            return [_Comparator("<", ParsedSemver(maj + 1, 0, 0))]
        return [_Comparator(op, ParsedSemver(maj, 0, 0))]
    if pw:
        if op == "=":
            return [_Comparator(">=", ParsedSemver(maj, min_, 0)), _Comparator("<", ParsedSemver(maj, min_ + 1, 0))]
        if op == ">":
            return [_Comparator(">=", ParsedSemver(maj, min_ + 1, 0))]
        if op == "<=":
            return [_Comparator("<", ParsedSemver(maj, min_ + 1, 0))]
        return [_Comparator(op, ParsedSemver(maj, min_, 0))]
    return [_Comparator(op, ParsedSemver(maj, min_, pat, pre))]


def _parse_range(range_str: str) -> list[list[_Comparator]] | None:
    if not isinstance(range_str, str) or not range_str.strip():
        return None
    sets: list[list[_Comparator]] = []
    for part in range_str.split("||"):
        s = part.strip()
        if not s:
            return None
        hm = re.match(r"^([^\\s]+)\\s+-\\s+([^\\s]+)$", s)
        if hm:
            low = _parse_partial(hm.group(1))
            high = _parse_partial(hm.group(2))
            if low is None or high is None or low[0] or high[0]:
                return None
            comps = [_Comparator(">=", ParsedSemver(low[3], low[4], low[5], low[6]))]
            if high[1]:
                comps.append(_Comparator("<", ParsedSemver(high[3] + 1, 0, 0)))
            elif high[2]:
                comps.append(_Comparator("<", ParsedSemver(high[3], high[4] + 1, 0)))
            else:
                comps.append(_Comparator("<=", ParsedSemver(high[3], high[4], high[5], high[6])))
            sets.append(comps)
            continue
        comps_tok: list[_Comparator] = []
        for tok in s.split():
            exp = _expand_token(tok)
            if exp is None:
                return None
            comps_tok.extend(exp)
        if not comps_tok:
            return None
        sets.append(comps_tok)
    return sets


def _test_comp(sv: ParsedSemver, comp: _Comparator) -> bool:
    if comp.wildcard:
        return True
    c = compare_semver(sv, comp.ver)
    if comp.op == "=":
        return c == 0
    if comp.op == ">":
        return c > 0
    if comp.op == ">=":
        return c >= 0
    if comp.op == "<":
        return c < 0
    if comp.op == "<=":
        return c <= 0
    return False


def satisfies_semver(version: str | ParsedSemver, range_str: str, include_prerelease: bool = False) -> bool:
    sv = parse_semver(version) if isinstance(version, str) else version
    if sv is None:
        return False
    sets = _parse_range(range_str)
    if sets is None:
        return False
    for comps in sets:
        if not all(_test_comp(sv, c) for c in comps):
            continue
        if not include_prerelease and sv.prerelease:
            allowed = any(
                c.ver.prerelease
                and c.ver.major == sv.major
                and c.ver.minor == sv.minor
                and c.ver.patch == sv.patch
                for c in comps
            )
            if not allowed:
                continue
        return True
    return False


def resolve_spi_home(env: dict[str, str] | None = None) -> pathlib.Path:
    e = env if env is not None else os.environ
    if e.get("HARNESS_SPI_HOME"):
        return pathlib.Path(e["HARNESS_SPI_HOME"]).expanduser().resolve()
    if e.get("XDG_CONFIG_HOME"):
        return pathlib.Path(e["XDG_CONFIG_HOME"]).expanduser().resolve() / "harness-spi"
    return pathlib.Path.home() / ".config" / "harness-spi"


def contract_slug(contract_id: str) -> str:
    return contract_id.replace("/", "__")


def contract_to_env_var(contract_id: str) -> str:
    at = contract_id.rfind("@")
    if at <= 0:
        cleaned = re.sub(r"[^A-Za-z0-9]+", "_", contract_id).strip("_").upper()
        return f"HARNESS_SPI_BIND_{cleaned}"
    base = contract_id[:at]
    epoch = contract_id[at + 1 :].replace(".", "_")
    norm = re.sub(r"[^A-Za-z0-9]+", "_", base).strip("_").upper()
    return f"HARNESS_SPI_BIND_{norm}_V{epoch}"


def expand_tilde(val: str, env: dict[str, str] | None = None) -> str:
    e = env if env is not None else os.environ
    home = e.get("HOME") or str(pathlib.Path.home())
    if val == "~":
        return home
    if val.startswith("~/"):
        return str(pathlib.Path(home) / val[2:])
    return val


def deep_expand_tilde(obj: object, env: dict[str, str] | None = None) -> object:
    if isinstance(obj, str):
        return expand_tilde(obj, env)
    if isinstance(obj, list):
        return [deep_expand_tilde(x, env) for x in obj]
    if isinstance(obj, dict):
        return {k: deep_expand_tilde(v, env) for k, v in obj.items()}
    return obj


def encode_ndjson(payload: dict[str, object]) -> str:
    return json.dumps(payload, separators=(",", ":")) + "\\n"


def parse_ndjson_lines(raw: str) -> list[dict[str, object]]:
    out: list[dict[str, object]] = []
    for line in raw.splitlines():
        trimmed = line.strip()
        if not trimmed:
            continue
        out.append(json.loads(trimmed))
    return out


@dataclass(frozen=True)
class ResolutionResult:
    contract: str
    cardinality: str
    tier: str
    directive: str
    selected: list[dict[str, object]] = field(default_factory=list)


def resolve_candidates(
    contract_id: str,
    candidates: list[dict[str, object]],
    *,
    cardinality: str = "singleton",
    env_value: str | None = None,
    workspace_binding: dict[str, object] | None = None,
    user_binding: dict[str, object] | None = None,
    contract_range: str | None = None,
    required_features: list[str] | None = None,
    include_prerelease: bool = False,
) -> ResolutionResult:
    if env_value in ("builtin", "disabled"):
        return ResolutionResult(contract_id, cardinality, "env", env_value, [])

    ws_bind = workspace_binding or {}
    usr_bind = user_binding or {}
    active_ranges: list[str] = []
    if contract_range:
        active_ranges.append(contract_range)
    if isinstance(ws_bind.get("contractRange"), str) and ws_bind["contractRange"]:
        active_ranges.append(str(ws_bind["contractRange"]))
    if isinstance(usr_bind.get("contractRange"), str) and usr_bind["contractRange"]:
        active_ranges.append(str(usr_bind["contractRange"]))

    disabled = set(str(x) for x in (usr_bind.get("disabled") or [])) | set(
        str(x) for x in (ws_bind.get("disabled") or [])
    )
    req_feats = required_features or []

    eligible: list[dict[str, object]] = []
    for cand in candidates:
        cid = str(cand.get("id", ""))
        ver = str(cand.get("contractVersion") or channel_to_default_version(contract_id) or "1.0.0")
        if not contract_version_matches_channel(contract_id, ver):
            continue
        if cand.get("enabled") is False or cid in disabled:
            continue
        if not cand.get("permissionsOk", True) or not cand.get("healthOk", True):
            continue
        if any(not satisfies_semver(ver, r, include_prerelease) for r in active_ranges):
            continue
        feats = set(str(f) for f in (cand.get("features") or []))
        if any(f not in feats for f in req_feats):
            continue
        eligible.append({**cand, "contractVersion": ver})

    def _cmp_cand(a: dict[str, object], b: dict[str, object]) -> int:
        pa = int(a.get("priority", 100) or 0)
        pb = int(b.get("priority", 100) or 0)
        if pa != pb:
            return -1 if pb < pa else 1
        vc = compare_semver(str(b.get("contractVersion", "0.0.0")), str(a.get("contractVersion", "0.0.0")))
        if vc != 0:
            return vc
        ia, ib = str(a.get("id", "")), str(b.get("id", ""))
        return -1 if ia < ib else (1 if ia > ib else 0)

    eligible.sort(key=cmp_to_key(_cmp_cand))

    if cardinality == "singleton":
        if env_value:
            for e in eligible:
                if e.get("id") == env_value:
                    return ResolutionResult(contract_id, cardinality, "env", env_value, [e])
        ws_pref = ws_bind.get("preferred") or ([ws_bind["provider"]] if ws_bind.get("provider") else [])
        for pid in ws_pref:
            if pid in ("builtin", "disabled"):
                return ResolutionResult(contract_id, cardinality, "workspace", str(pid), [])
            for e in eligible:
                if e.get("id") == pid:
                    return ResolutionResult(contract_id, cardinality, "workspace", str(pid), [e])
        usr_prov = usr_bind.get("provider")
        if usr_prov in ("builtin", "disabled"):
            return ResolutionResult(contract_id, cardinality, "user-binding", str(usr_prov), [])
        if isinstance(usr_prov, str) and usr_prov:
            for e in eligible:
                if e.get("id") == usr_prov:
                    return ResolutionResult(contract_id, cardinality, "user-binding", usr_prov, [e])
        if eligible:
            return ResolutionResult(contract_id, cardinality, "auto-priority", str(eligible[0]["id"]), [eligible[0]])
        return ResolutionResult(contract_id, cardinality, "fallback", "builtin", [])

    explicit_order: list[str] | None = None
    order_tier = "auto-priority"
    if env_value:
        explicit_order = [s.strip() for s in env_value.split(",") if s.strip()]
        order_tier = "env"
    elif isinstance(ws_bind.get("order"), list) and ws_bind["order"]:
        explicit_order = [str(x) for x in ws_bind["order"]]
        order_tier = "workspace"
    elif isinstance(usr_bind.get("order"), list) and usr_bind["order"]:
        explicit_order = [str(x) for x in usr_bind["order"]]
        order_tier = "user-binding"

    ordered = list(eligible)
    tier = order_tier if explicit_order else ("auto-priority" if ordered else "fallback")
    if explicit_order:
        by_id = {str(e["id"]): e for e in eligible}
        pinned = [by_id[pid] for pid in explicit_order if pid in by_id]
        pinned_ids = {str(e["id"]) for e in pinned}
        rest = [e for e in eligible if str(e["id"]) not in pinned_ids]
        ordered = pinned + rest
    directive = ",".join(str(e["id"]) for e in ordered) if ordered else "none"
    return ResolutionResult(contract_id, cardinality, tier, directive, ordered)


def execute_pipeline_fail_fast_deny(
    stages: list[tuple[str, Callable[[dict[str, object]], dict[str, object]]]],
    params: dict[str, object],
    *,
    fail_mode: str = "fail-closed",
) -> dict[str, object]:
    rank = {"allow": 0, "ask": 1, "deny": 2}
    final_dec = "allow"
    winning_stage: dict[str, object] | None = None
    executed: list[dict[str, object]] = []
    for stage_id, fn in stages:
        res = fn(params)
        if not res.get("ok"):
            dec = "deny" if fail_mode == "fail-closed" else "allow"
            err = res.get("error") or {}
            reason = f'Stage "{stage_id}" failed ({fail_mode}): {err.get("message", "unknown error")}'
            st = {"provider": stage_id, "ok": False, "decision": dec, "reason": reason, "error": err}
            executed.append(st)
            if dec == "deny":
                return {
                    "ok": True,
                    "shortCircuited": True,
                    "stages": executed,
                    "verdict": {"decision": "deny", "reason": reason, "provider": stage_id, "failClosed": True},
                }
            continue
        raw_result = res.get("result") or {}
        raw_dec = str(raw_result.get("decision", "allow")).lower()
        norm_dec = "deny" if raw_dec in ("deny", "forbidden") else ("ask" if raw_dec in ("ask", "prompt") else "allow")
        st = {"provider": stage_id, "ok": True, "decision": norm_dec, "result": raw_result}
        executed.append(st)
        if rank[norm_dec] > rank[final_dec]:
            final_dec = norm_dec
            winning_stage = st
        if norm_dec == "deny":
            return {
                "ok": True,
                "shortCircuited": True,
                "stages": executed,
                "verdict": {
                    "decision": "deny",
                    "reason": raw_result.get("reason") or f"Denied by {stage_id}",
                    "ruleId": raw_result.get("ruleId"),
                    "provider": stage_id,
                },
            }
    win_res = (winning_stage or {}).get("result") or {}
    return {
        "ok": True,
        "shortCircuited": False,
        "stages": executed,
        "verdict": {
            "decision": final_dec,
            "reason": win_res.get("reason"),
            "ruleId": win_res.get("ruleId"),
            "provider": (winning_stage or {}).get("provider"),
        },
    }


def execute_collection_isolated(
    contributors: list[tuple[str, Callable[[dict[str, object]], dict[str, object]]]],
    params: dict[str, object],
) -> dict[str, object]:
    results: list[dict[str, object]] = []
    errors: list[dict[str, object]] = []
    for cid, fn in contributors:
        res = fn(params)
        if res.get("ok"):
            results.append({"provider": cid, "ok": True, "result": res.get("result")})
        else:
            errors.append({"provider": cid, "ok": False, "error": res.get("error")})
    return {"ok": True, "results": results, "errors": errors}


class SpiContainer:
    """Zero-dependency Level 0-4 Python SPI IoC Container."""

    def __init__(self, env: dict[str, str] | None = None, workspace_root: str | None = None) -> None:
        self.env = dict(env if env is not None else os.environ)
        self.workspace_root = workspace_root
        self.injected: dict[str, list[dict[str, object]]] = {}

    def inject(self, contract_id: str, provider_id: str, fn: Callable[[str, dict[str, object]], object], **meta: object) -> None:
        self.injected.setdefault(contract_id, []).append({"id": provider_id, "invoke": fn, **meta})

    def _load_descriptors(self, contract_id: str) -> list[dict[str, object]]:
        pdir = resolve_spi_home(self.env) / "contracts" / contract_slug(contract_id) / "providers"
        if not pdir.is_dir():
            return []
        out: list[dict[str, object]] = []
        for fp in sorted(pdir.glob("*.json")):
            try:
                data = json.loads(fp.read_text(encoding="utf-8"))
                if isinstance(data, dict) and data.get("contract") == contract_id and data.get("id"):
                    out.append(data)
            except Exception:
                continue
        return out

    def invoke_descriptor(self, desc: dict[str, object], op: str, params: dict[str, object]) -> dict[str, object]:
        transport = str(desc.get("transport", "exec"))
        route = list((desc.get("opRouting") or {}).get(op) or (desc.get("transports") or {}).keys()) if transport == "hybrid" else [transport]
        last_err: dict[str, object] = {"code": "UNAVAILABLE", "message": f'No usable transport for op "{op}"'}
        for kind in route:
            if kind == "static":
                cfg = deep_expand_tilde(desc.get("static") or (desc.get("transports") or {}).get("static") or {}, self.env)
                if isinstance(cfg, dict) and op in cfg:
                    return {"ok": True, "transport": "static", "result": cfg[op]}
                last_err = {"code": "UNSUPPORTED_OP", "message": f'Static provider missing op "{op}"'}
            elif kind == "state":
                cfg = desc.get("state") or (desc.get("transports") or {}).get("state") or {}
                reg_raw = cfg.get("registryFile") if isinstance(cfg, dict) else None
                if isinstance(reg_raw, str):
                    reg_path = pathlib.Path(expand_tilde(reg_raw, self.env))
                    if reg_path.is_file():
                        reg = json.loads(reg_path.read_text(encoding="utf-8"))
                        if isinstance(reg, dict) and op in reg:
                            return {"ok": True, "transport": "state", "result": deep_expand_tilde(reg[op], self.env)}
                last_err = {"code": "UNAVAILABLE", "message": "State file unavailable"}
            elif kind == "exec":
                cfg = desc.get("exec") or (desc.get("transports") or {}).get("exec") or {}
                if isinstance(cfg, dict) and cfg.get("command"):
                    req = {
                        "spi": SPI_VERSION,
                        "id": f"req_{uuid.uuid4().hex[:8]}",
                        "contract": desc["contract"],
                        "op": op,
                        "params": params,
                    }
                    timeout_s = max(0.1, float(cfg.get("timeoutMs", 3000)) / 1000.0)
                    cmd = [str(cfg["command"]), *[str(a) for a in (cfg.get("args") or [])]]
                    proc = subprocess.run(cmd, input=encode_ndjson(req), text=True, capture_output=True, timeout=timeout_s, env={**self.env, **(cfg.get("env") or {})}, check=False)
                    lines = [ln.strip() for ln in proc.stdout.splitlines() if ln.strip()]
                    if lines:
                        return json.loads(lines[-1])
                    last_err = {"code": "UNAVAILABLE", "message": proc.stderr.strip() or f"Exit {proc.returncode}"}
            elif kind == "ipc":
                cfg = desc.get("ipc") or (desc.get("transports") or {}).get("ipc") or {}
                if isinstance(cfg, dict) and cfg.get("protocol") == "unix" and cfg.get("socketPath"):
                    sock_path = expand_tilde(str(cfg["socketPath"]), self.env)
                    req = {
                        "spi": SPI_VERSION,
                        "id": f"req_{uuid.uuid4().hex[:8]}",
                        "contract": desc["contract"],
                        "op": op,
                        "params": params,
                    }
                    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
                        s.settimeout(max(0.1, float(cfg.get("timeoutMs", 1500)) / 1000.0))
                        s.connect(sock_path)
                        s.sendall(encode_ndjson(req).encode("utf-8"))
                        buf = b""
                        while b"\\n" not in buf:
                            chunk = s.recv(65536)
                            if not chunk:
                                break
                            buf += chunk
                    lines = [ln.strip() for ln in buf.decode("utf-8").splitlines() if ln.strip()]
                    if lines:
                        return json.loads(lines[-1])
        return {"ok": False, "error": last_err}

    def invoke_singleton(
        self,
        contract_id: str,
        op: str,
        params: dict[str, object] | None = None,
        *,
        contract_range: str | None = None,
        required_features: list[str] | None = None,
        fail_mode: str = "fail-open",
        fallback: Callable[[str, dict[str, object]], object] | None = None,
    ) -> dict[str, object]:
        p = params or {}
        if contract_id in self.injected and self.injected[contract_id]:
            cand = self.injected[contract_id][0]
            try:
                return {"ok": True, "provider": cand["id"], "tier": "injected", "transport": "injected", "result": cand["invoke"](op, p)}
            except Exception as exc:
                if fail_mode == "fail-open" and fallback is not None:
                    return {"ok": True, "provider": "builtin-fallback", "tier": "fallback", "transport": "builtin", "result": fallback(op, p)}
                return {"ok": False, "provider": cand["id"], "tier": "injected", "error": {"code": "INTERNAL", "message": str(exc)}}
        plan = resolve_candidates(
            contract_id,
            self._load_descriptors(contract_id),
            cardinality="singleton",
            env_value=self.env.get(contract_to_env_var(contract_id)),
            contract_range=contract_range,
            required_features=required_features,
        )
        if plan.selected:
            res = self.invoke_descriptor(plan.selected[0], op, p)
            if res.get("ok"):
                return {**res, "provider": plan.selected[0]["id"], "tier": plan.tier}
            if fail_mode == "fail-open" and fallback is not None:
                return {"ok": True, "provider": "builtin-fallback", "tier": "fallback", "transport": "builtin", "result": fallback(op, p)}
            return {**res, "provider": plan.selected[0]["id"], "tier": plan.tier}
        if fallback is not None and plan.directive != "disabled":
            return {"ok": True, "provider": "builtin-fallback", "tier": plan.tier, "transport": "builtin", "result": fallback(op, p)}
        return {"ok": False, "provider": None, "tier": plan.tier, "error": {"code": "UNAVAILABLE", "message": f"No provider for {contract_id}"}}


def run_exec_provider(
    provider_id: str,
    handlers: dict[str, Callable[[dict[str, object]], object]],
) -> None:
    raw = sys.stdin.read().strip()
    if not raw:
        return
    for line in raw.splitlines():
        trimmed = line.strip()
        if not trimmed:
            continue
        req = json.loads(trimmed)
        req_id = req.get("id", "req")
        op = str(req.get("op", ""))
        if op == "spi.ping":
            sys.stdout.write(encode_ndjson({"spi": SPI_VERSION, "id": req_id, "ok": True, "provider": provider_id, "result": {"pong": True}}))
            continue
        fn = handlers.get(op)
        if fn is None:
            sys.stdout.write(
                encode_ndjson({
                    "spi": SPI_VERSION,
                    "id": req_id,
                    "ok": False,
                    "provider": provider_id,
                    "error": {"code": "UNSUPPORTED_OP", "message": f'Unsupported op "{op}"', "retryable": False},
                })
            )
            continue
        try:
            result = fn(req.get("params") or {})
            sys.stdout.write(encode_ndjson({"spi": SPI_VERSION, "id": req_id, "ok": True, "provider": provider_id, "result": result}))
        except SpiProviderError as exc:
            sys.stdout.write(
                encode_ndjson({
                    "spi": SPI_VERSION,
                    "id": req_id,
                    "ok": False,
                    "provider": provider_id,
                    "error": {"code": exc.code, "message": exc.message, "retryable": exc.retryable},
                })
            )
        except Exception as exc:
            sys.stdout.write(
                encode_ndjson({
                    "spi": SPI_VERSION,
                    "id": req_id,
                    "ok": False,
                    "provider": provider_id,
                    "error": {"code": "INTERNAL", "message": str(exc), "retryable": False},
                })
            )
    sys.stdout.flush()
`;
}

export class PythonTarget implements LanguageTarget {
  readonly id = 'py';
  readonly displayName = 'Python 3.11+ (stdlib)';
  readonly fileExtension = '.py';

  mapPrimitive(type: IrPrimitiveType): string {
    return PY_TYPE_RENDERER.visitPrimitive(type);
  }

  emitStruct(model: IrNamedStructModel, ctx: EmitterContext): string {
    const modelsByName = new Map<string, IrModel>(ctx.ir.models.map((m) => [m.name, m]));
    const lines: string[] = [];
    lines.push('@dataclass(frozen=True)');
    lines.push(`class ${model.name}:`);
    if (model.description) {
      lines.push(`    """${model.description.replace(/"""/g, '\\"\\"\\"')}"""`);
    }
    if (model.fields.length === 0) {
      lines.push('    pass');
    } else {
      const reqFields = model.fields.filter((f) => f.required);
      const optFields = model.fields.filter((f) => !f.required);
      for (const f of reqFields) {
        lines.push(`    ${toPyFieldName(f.name)}: ${ctx.renderType(f.type)}`);
      }
      for (const f of optFields) {
        const rendered = ctx.renderType(f.type);
        const pyT = rendered.endsWith('| None') ? rendered : `${rendered} | None`;
        lines.push(`    ${toPyFieldName(f.name)}: ${pyT} = None`);
      }
    }
    lines.push('');
    lines.push('    @classmethod');
    lines.push(`    def from_dict(cls, raw: dict[str, object]) -> ${model.name}:`);
    if (model.fields.length === 0) {
      lines.push('        return cls()');
    } else {
      lines.push('        return cls(');
      for (const f of model.fields) {
        const pyAttr = toPyFieldName(f.name);
        const hydrated = renderPyFromDictExpr(`raw.get(${pyLit(f.name)})`, f.type, modelsByName);
        lines.push(`            ${pyAttr}=${hydrated},  # type: ignore[arg-type]`);
      }
      lines.push('        )');
    }
    lines.push('');
    lines.push('    def to_dict(self) -> dict[str, object]:');
    lines.push('        out: dict[str, object] = {}');
    for (const f of model.fields) {
      const pyAttr = toPyFieldName(f.name);
      if (f.required) {
        lines.push(`        out[${pyLit(f.name)}] = _serialize_model_value(self.${pyAttr})`);
      } else {
        lines.push(`        if self.${pyAttr} is not None:`);
        lines.push(`            out[${pyLit(f.name)}] = _serialize_model_value(self.${pyAttr})`);
      }
    }
    lines.push('        return out');
    lines.push('');
    lines.push('    def __getitem__(self, key: str) -> object:');
    lines.push('        return self.to_dict()[key]');
    lines.push('');
    lines.push('    def __contains__(self, key: object) -> bool:');
    lines.push('        return isinstance(key, str) and key in self.to_dict()');
    return lines.join('\n');
  }

  emitClosedEnum(model: IrClosedEnumModel): string {
    const lines: string[] = [`class ${model.name}(str, Enum):`];
    if (model.description) lines.push(`    """${model.description.replace(/"""/g, '\\"\\"\\"')}"""`);
    for (const val of model.values) {
      lines.push(`    ${toPyEnumMember(val)} = ${pyLit(val)}`);
    }
    lines.push('');
    const vals = model.values.map((v) => pyLit(v)).join(', ');
    lines.push(`${toSnakeCase(model.name).toUpperCase()}_VALUES: tuple[str, ...] = (${vals},)`);
    return lines.join('\n');
  }

  emitOpenEnum(model: IrOpenEnumModel): string {
    const lines: string[] = [];
    if (model.description) lines.push(`# ${model.description}`);
    lines.push(`${model.name} = str`);
    const vals = model.values.map((v) => pyLit(v)).join(', ');
    lines.push(`KNOWN_${toSnakeCase(model.name).toUpperCase()}_VALUES: tuple[str, ...] = (${vals},)`);
    return lines.join('\n');
  }

  emitTaggedUnion(model: IrTaggedUnionModel, ctx: EmitterContext): string {
    const variants = model.variants.map((v) => ctx.renderType(v.type)).join(' | ');
    return `${model.name} = ${variants}`;
  }

  emitValidator(model: IrModel): string {
    const fn = `validate_${toSnakeCase(model.name)}`;
    const lines: string[] = [];
    if (model.kind === 'closed-enum') {
      const vals = model.values.map((v) => pyLit(v)).join(', ');
      lines.push(`def ${fn}(value: object, path: str = "$") -> list[str]:`);
      lines.push(`    if not isinstance(value, str) or value not in (${vals},):`);
      lines.push(`        return [f"{path}: expected one of (${model.values.join(', ')})"]`);
      lines.push('    return []');
      return lines.join('\n');
    }
    if (model.kind === 'open-enum') {
      lines.push(`def ${fn}(value: object, path: str = "$") -> list[str]:`);
      lines.push('    if not isinstance(value, str):');
      lines.push('        return [f"{path}: expected str"]');
      lines.push('    return []');
      return lines.join('\n');
    }
    if (model.kind === 'tagged-union') {
      lines.push(`def ${fn}(value: object, path: str = "$") -> list[str]:`);
      lines.push('    if not isinstance(value, dict):');
      lines.push('        return [f"{path}: expected dict"]');
      lines.push('    return []');
      return lines.join('\n');
    }

    lines.push(`def ${fn}(value: object, path: str = "$") -> list[str]:`);
    lines.push('    if not isinstance(value, dict):');
    lines.push('        return [f"{path}: expected dict"]');
    lines.push('    errors: list[str] = []');
    for (const f of model.fields) {
      const k = pyLit(f.name);
      if (f.required) {
        lines.push(`    if ${k} not in value or value[${k}] is None:`);
        if (f.type.kind === 'nullable') {
          lines.push(`        if ${k} not in value:`);
          lines.push(`            errors.append(f"{path}: missing required property ${f.name}")`);
        } else {
          lines.push(`        errors.append(f"{path}: missing required property ${f.name}")`);
        }
        const fLines = renderPyFieldValidator(`value[${k}]`, f.type, `f"{path}.${f.name}"`, '        ');
        if (fLines.length > 0) {
          lines.push('    else:');
          lines.push(...fLines);
        }
      } else {
        const fLines = renderPyFieldValidator(`value[${k}]`, f.type, `f"{path}.${f.name}"`, '        ');
        if (fLines.length > 0) {
          lines.push(`    if ${k} in value and value[${k}] is not None:`);
          lines.push(...fLines);
        }
      }
    }
    if (model.additionalProperties && typeof model.additionalProperties === 'object') {
      const known = model.fields.map((f) => pyLit(f.name)).join(', ');
      lines.push(`    _known = {${known}}`);
      lines.push('    for _k, _v in value.items():');
      lines.push('        if _k in _known:');
      lines.push('            continue');
      lines.push(...renderPyFieldValidator('_v', model.additionalProperties, 'f"{path}.{_k}"', '        '));
    }
    lines.push('    return errors');
    return lines.join('\n');
  }

  emitModelsFile(ir: ContractIR, ctx: EmitterContext): string {
    const header = ctx.options.headerComment ?? `"""Auto-generated Python 3.11+ models for ${ir.contract.id} (v${ir.contract.version})."""`;
    const parts: string[] = [
      header,
      'from __future__ import annotations',
      '',
      'from dataclasses import dataclass',
      'from enum import Enum',
      '',
      'def _serialize_model_value(val: object) -> object:',
      '    if hasattr(val, "to_dict") and callable(getattr(val, "to_dict")):',
      '        return val.to_dict()',
      '    if isinstance(val, Enum):',
      '        return val.value',
      '    if isinstance(val, list):',
      '        return [_serialize_model_value(item) for item in val]',
      '    if isinstance(val, dict):',
      '        return {str(k): _serialize_model_value(v) for k, v in val.items()}',
      '    return val',
      '',
    ];
    for (const model of ir.models) {
      if (model.kind === 'named-struct') parts.push(this.emitStruct(model, ctx), '');
      else if (model.kind === 'closed-enum') parts.push(this.emitClosedEnum(model), '');
      else if (model.kind === 'open-enum') parts.push(this.emitOpenEnum(model), '');
      else if (model.kind === 'tagged-union') parts.push(this.emitTaggedUnion(model, ctx), '');
    }
    const p = ir.contract.pascalName;
    parts.push(`${p.toUpperCase()}_CONTRACT_ID = ${pyLit(ir.contract.id)}`);
    parts.push(`${p.toUpperCase()}_CONTRACT_VERSION = ${pyLit(ir.contract.version)}`);
    parts.push(`${p.toUpperCase()}_OPERATIONS: tuple[str, ...] = (${ir.operations.map((o) => pyLit(o.name)).join(', ')},)`);
    if (ir.errors.length > 0) {
      parts.push(`${p.toUpperCase()}_ERROR_CODES: tuple[str, ...] = (${ir.errors.map((e) => pyLit(e.code)).join(', ')},)`);
    }
    parts.push('');
    return parts.join('\n');
  }

  emitValidatorsFile(ir: ContractIR, ctx: EmitterContext): string {
    const header = ctx.options.headerComment ?? `"""Auto-generated Python validators for ${ir.contract.id} (v${ir.contract.version})."""`;
    const lines: string[] = [header, 'from __future__ import annotations', ''];
    const emitted = new Set<string>();
    for (const model of ir.models) {
      emitted.add(`validate_${toSnakeCase(model.name)}`);
      lines.push(this.emitValidator(model), '');
    }
    const cSnake = toSnakeCase(ir.contract.pascalName);
    for (const op of ir.operations) {
      const opSnake = toSnakeCase(op.pascalName);
      const paramsFn = `validate_${cSnake}_${opSnake}_params`;
      if (!emitted.has(paramsFn)) {
        emitted.add(paramsFn);
        lines.push(`def ${paramsFn}(value: object, path: str = "$") -> list[str]:`);
        if (op.paramsModelName) {
          lines.push(`    return validate_${toSnakeCase(op.paramsModelName)}(value, path)`);
        } else {
          lines.push('    errors: list[str] = []');
          lines.push(...renderPyFieldValidator('value', op.paramsType, 'path', '    '));
          lines.push('    return errors');
        }
        lines.push('');
      }
      const shortParamsFn = `validate_${toSnakeCase(op.name)}_params`;
      if (!emitted.has(shortParamsFn)) {
        emitted.add(shortParamsFn);
        lines.push(`${shortParamsFn} = ${paramsFn}`, '');
      }

      const fn = `validate_${cSnake}_${opSnake}_result`;
      if (!emitted.has(fn)) {
        emitted.add(fn);
        lines.push(`def ${fn}(value: object, path: str = "$") -> list[str]:`);
        if (op.resultModelName) {
          lines.push(`    return validate_${toSnakeCase(op.resultModelName)}(value, path)`);
        } else {
          lines.push('    errors: list[str] = []');
          lines.push(...renderPyFieldValidator('value', op.resultType, 'path', '    '));
          lines.push('    return errors');
        }
        lines.push('');
      }
      const shortResultFn = `validate_${toSnakeCase(op.name)}_result`;
      if (!emitted.has(shortResultFn)) {
        emitted.add(shortResultFn);
        lines.push(`${shortResultFn} = ${fn}`, '');
      }
    }
    void ctx;
    return lines.join('\n');
  }

  emitConsumerPort(ir: ContractIR, ctx: EmitterContext): string {
    const p = ir.contract.pascalName;
    const cSnake = toSnakeCase(p);
    const modelsByName = new Map<string, IrModel>(ir.models.map((m) => [m.name, m]));
    const modelImports = ['_serialize_model_value', ...ir.models.map((m) => m.name)];
    const validatorImports = ir.operations.map((op) => `validate_${cSnake}_${toSnakeCase(op.pascalName)}_result`);
    const header = ctx.options.headerComment ?? `"""Auto-generated Python consumer port & SPI client for ${ir.contract.id}."""`;
    const lines: string[] = [
      header,
      'from __future__ import annotations',
      '',
      'from abc import ABC',
      'from typing import Protocol',
      '',
      'try:',
      '    from .spi_kernel import SpiContainer, SpiProviderError',
      `    from .models import ${modelImports.join(', ')}`,
      ...(validatorImports.length > 0 ? [`    from .validators import ${validatorImports.join(', ')}`] : []),
      'except ImportError:',
      '    from spi_kernel import SpiContainer, SpiProviderError',
      `    from models import ${modelImports.join(', ')}`,
      ...(validatorImports.length > 0 ? [`    from validators import ${validatorImports.join(', ')}`] : []),
      '',
      `class ${p}TransportInvoker(Protocol):`,
      '    def invoke(self, op: str, params: dict[str, object]) -> dict[str, object]: ...',
      '',
      `class ${p}ConsumerPort(ABC):`,
      `    contract_id: str = ${pyLit(ir.contract.id)}`,
      `    contract_version: str = ${pyLit(ir.contract.version)}`,
      '',
      `    def __init__(self, invoker: ${p}TransportInvoker) -> None:`,
      '        self._invoker = invoker',
      '',
      '    def invoke(self, op: str, params: dict[str, object] | None = None) -> dict[str, object]:',
      '        return self._invoker.invoke(op, params or {})',
      '',
    ];
    for (const op of ir.operations) {
      const opSnake = toSnakeCase(op.name);
      const pyParamsType = ctx.renderType(op.paramsType);
      const pyResultType = ctx.renderType(op.resultType);
      const validatorFn = `validate_${cSnake}_${toSnakeCase(op.pascalName)}_result`;
      const resultModel = op.resultModelName ? modelsByName.get(op.resultModelName) : undefined;

      lines.push(`    def ${opSnake}(self, params: dict[str, object] | None = None) -> dict[str, object]:`);
      if (op.summary) lines.push(`        """${op.summary.replace(/"""/g, '\\"\\"\\"')}"""`);
      lines.push(`        return self.invoke(${pyLit(op.name)}, params or {})`);
      lines.push('');

      const typedParamSig = op.paramsModelName
        ? `params: ${pyParamsType} | dict[str, object]`
        : `params: ${pyParamsType} | None = None`;
      lines.push(`    def ${opSnake}_typed(self, ${typedParamSig}) -> ${pyResultType}:`);
      if (op.summary) lines.push(`        """Strongly-typed wrapper for ${op.name}."""`);
      lines.push('        if params is None:');
      lines.push('            raw_params: dict[str, object] = {}');
      lines.push('        elif hasattr(params, "to_dict") and callable(getattr(params, "to_dict")):');
      lines.push('            raw_params = params.to_dict()  # type: ignore[assignment]');
      lines.push('        elif isinstance(params, dict):');
      lines.push('            raw_params = {str(k): _serialize_model_value(v) for k, v in params.items()}');
      lines.push('        else:');
      lines.push(`            raise SpiProviderError("INVALID_PARAMS", f'Invalid params for "${op.name}"')`);
      lines.push(`        resp = self.${opSnake}(raw_params)`);
      lines.push('        if not isinstance(resp, dict) or not resp.get("ok"):');
      lines.push('            err_obj = resp.get("error") if isinstance(resp, dict) else None');
      lines.push('            code = str(err_obj.get("code") or "INTERNAL") if isinstance(err_obj, dict) else "INTERNAL"');
      lines.push(`            msg = str(err_obj.get("message") or 'Operation "${op.name}" failed') if isinstance(err_obj, dict) else 'Operation "${op.name}" failed'`);
      lines.push('            retryable = bool(err_obj.get("retryable", False)) if isinstance(err_obj, dict) else False');
      lines.push('            raise SpiProviderError(code, msg, retryable=retryable)');
      lines.push('        wire_result = _serialize_model_value(resp.get("result"))');
      lines.push(`        errs = ${validatorFn}(wire_result, "result")`);
      lines.push('        if errs:');
      lines.push('            raise SpiProviderError("SCHEMA_MISMATCH", "; ".join(errs))');
      if (resultModel?.kind === 'named-struct') {
        lines.push(`        return ${resultModel.name}.from_dict(wire_result)  # type: ignore[arg-type]`);
      } else if (resultModel?.kind === 'closed-enum') {
        lines.push(`        return ${resultModel.name}(wire_result)  # type: ignore[arg-type]`);
      } else {
        lines.push('        return wire_result  # type: ignore[return-value]');
      }
      lines.push('');
    }
    lines.push(`class Default${p}Client(${p}ConsumerPort):`);
    lines.push('    pass');
    lines.push('');
    lines.push(`${p}Client = Default${p}Client`);
    lines.push('');
    lines.push(`class Spi${p}Invoker:`);
    lines.push('    def __init__(self, container: SpiContainer | None = None, *, contract_range: str | None = None) -> None:');
    lines.push('        self._container = container or SpiContainer()');
    lines.push('        self._contract_range = contract_range');
    lines.push('');
    lines.push('    def invoke(self, op: str, params: dict[str, object]) -> dict[str, object]:');
    lines.push(`        return self._container.invoke_singleton(${pyLit(ir.contract.id)}, op, params, contract_range=self._contract_range, fail_mode=${pyLit(ir.contract.failMode)})`);
    lines.push('');
    return lines.join('\n');
  }

  emitProviderBase(ir: ContractIR, ctx: EmitterContext): string {
    const p = ir.contract.pascalName;
    const cSnake = toSnakeCase(p);
    const modelsByName = new Map<string, IrModel>(ir.models.map((m) => [m.name, m]));
    const modelImports = ['_serialize_model_value', ...ir.models.map((m) => m.name)];
    const validatorImports = ir.operations.map((op) => `validate_${cSnake}_${toSnakeCase(op.pascalName)}_params`);
    const header = ctx.options.headerComment ?? `"""Auto-generated Python provider base for ${ir.contract.id} (v${ir.contract.version})."""`;
    const lines: string[] = [
      header,
      'from __future__ import annotations',
      '',
      'from abc import ABC',
      'from typing import Callable',
      '',
      'try:',
      '    from .spi_kernel import SpiProviderError, run_exec_provider',
      `    from .models import ${modelImports.join(', ')}`,
      ...(validatorImports.length > 0 ? [`    from .validators import ${validatorImports.join(', ')}`] : []),
      'except ImportError:',
      '    from spi_kernel import SpiProviderError, run_exec_provider',
      `    from models import ${modelImports.join(', ')}`,
      ...(validatorImports.length > 0 ? [`    from validators import ${validatorImports.join(', ')}`] : []),
      '',
      `${p}ProviderError = SpiProviderError`,
      '',
      `class ${p}ProviderBase(ABC):`,
      `    contract_id: str = ${pyLit(ir.contract.id)}`,
      `    contract_version: str = ${pyLit(ir.contract.version)}`,
      '',
      '    def get_handlers(self) -> dict[str, Callable[[dict[str, object]], object]]:',
      '        return {}',
      '',
      '    def handle(self, op: str, params: dict[str, object] | None = None) -> object:',
      '        handlers = self.get_handlers()',
      '        fn = handlers.get(op)',
      '        if fn is None:',
      `            raise ${p}ProviderError("UNSUPPORTED_OP", f'Unsupported operation "{op}"')`,
      '        return fn(params or {})',
      '',
      '    def run_stdio(self, provider_id: str) -> None:',
      '        run_exec_provider(provider_id, self.get_handlers())',
      '',
      '    def as_invoker(self) -> object:',
      '        provider = self',
      '        class _DirectProviderInvoker:',
      '            def invoke(self, op: str, params: dict[str, object]) -> dict[str, object]:',
      '                try:',
      '                    return {"ok": True, "provider": "direct", "result": provider.handle(op, params)}',
      '                except SpiProviderError as exc:',
      '                    return {',
      '                        "ok": False,',
      '                        "provider": "direct",',
      '                        "error": {"code": exc.code, "message": exc.message, "retryable": exc.retryable},',
      '                    }',
      '                except Exception as exc:',
      '                    return {',
      '                        "ok": False,',
      '                        "provider": "direct",',
      '                        "error": {"code": "INTERNAL", "message": str(exc), "retryable": False},',
      '                    }',
      '        return _DirectProviderInvoker()',
      '',
      '    @classmethod',
    ];
    if (ir.operations.length === 0) {
      lines.push(`    def from_typed_handlers(cls) -> ${p}ProviderBase:`);
      lines.push('        class _TypedProvider(cls):  # type: ignore[valid-type, misc]');
      lines.push('            def get_handlers(self) -> dict[str, Callable[[dict[str, object]], object]]:');
      lines.push('                return {}');
      lines.push('        return _TypedProvider()');
      lines.push('');
    } else {
      lines.push('    def from_typed_handlers(');
      lines.push('        cls,');
      lines.push('        *,');
      for (const op of ir.operations) {
        const argName = toPyFieldName(op.name);
        const pyParamsType = ctx.renderType(op.paramsType);
        const pyResultType = ctx.renderType(op.resultType);
        lines.push(`        ${argName}: Callable[[${pyParamsType}], ${pyResultType} | dict[str, object]] | None = None,`);
      }
      lines.push(`    ) -> ${p}ProviderBase:`);
      lines.push('        registered: dict[str, Callable[[dict[str, object]], object]] = {}');
      for (const op of ir.operations) {
        const argName = toPyFieldName(op.name);
        const validatorFn = `validate_${cSnake}_${toSnakeCase(op.pascalName)}_params`;
        const paramsModel = op.paramsModelName ? modelsByName.get(op.paramsModelName) : undefined;
        lines.push(`        if ${argName} is not None:`);
        lines.push(`            _fn_${argName} = ${argName}`);
        lines.push(`            def _wrap_${argName}(raw_params: dict[str, object], _h=_fn_${argName}) -> object:`);
        lines.push('                payload = dict(raw_params or {})');
        lines.push(`                errs = ${validatorFn}(payload, "params")`);
        lines.push('                if errs:');
        lines.push(`                    raise ${p}ProviderError("INVALID_PARAMS", "; ".join(errs))`);
        if (paramsModel?.kind === 'named-struct') {
          lines.push(`                typed_params = ${paramsModel.name}.from_dict(payload)`);
        } else {
          lines.push('                typed_params = payload');
        }
        lines.push('                return _serialize_model_value(_h(typed_params))');
        lines.push(`            registered[${pyLit(op.name)}] = _wrap_${argName}`);
      }
      lines.push('        class _TypedProvider(cls):  # type: ignore[valid-type, misc]');
      lines.push('            def get_handlers(self) -> dict[str, Callable[[dict[str, object]], object]]:');
      lines.push('                return dict(registered)');
      lines.push('        return _TypedProvider()');
      lines.push('');
    }
    return lines.join('\n');
  }

  emitMockDouble(ir: ContractIR, ctx: EmitterContext): string {
    const p = ir.contract.pascalName;
    const header = ctx.options.headerComment ?? `"""Auto-generated Python mock provider seeded from TCK fixtures for ${ir.contract.id}."""`;
    const fixtures = (ir.tck?.fixtures ?? []).map((f) => ({
      id: f.id,
      op: f.op,
      params: f.params,
      expectOk: f.expectOk,
      result: f.result ?? null,
      errorCode: f.errorCode ?? null,
      errorMessage: f.errorMessage ?? null,
    }));
    const fixturesJson = JSON.stringify(fixtures, null, 2)
      .replace(/\btrue\b/g, 'True')
      .replace(/\bfalse\b/g, 'False')
      .replace(/\bnull\b/g, 'None');
    const lines: string[] = [
      header,
      'from __future__ import annotations',
      '',
      'import json',
      'from typing import Callable',
      '',
      'try:',
      `    from .provider import ${p}ProviderBase, ${p}ProviderError`,
      'except ImportError:',
      `    from provider import ${p}ProviderBase, ${p}ProviderError`,
      '',
      `${p.toUpperCase()}_FIXTURES: list[dict[str, object]] = ${fixturesJson}`,
      '',
      `class Mock${p}Provider(${p}ProviderBase):`,
      '    def __init__(self, fixtures: list[dict[str, object]] | None = None) -> None:',
      `        self._fixtures = fixtures if fixtures is not None else list(${p.toUpperCase()}_FIXTURES)`,
      '        self._overrides: dict[str, Callable[[dict[str, object]], object]] = {}',
      '',
      `    def with_handler(self, op: str, handler: Callable[[dict[str, object]], object]) -> Mock${p}Provider:`,
      '        self._overrides[op] = handler',
      '        return self',
      '',
      '    def get_handlers(self) -> dict[str, Callable[[dict[str, object]], object]]:',
      '        ops = {str(f["op"]) for f in self._fixtures} | set(self._overrides.keys())',
      '        return {op: (lambda params, _op=op: self.handle(_op, params)) for op in ops}',
      '',
      '    def handle(self, op: str, params: dict[str, object] | None = None) -> object:',
      '        p = params or {}',
      '        if op in self._overrides:',
      '            return self._overrides[op](p)',
      '        p_json = json.dumps(p, sort_keys=True)',
      '        match = next((f for f in self._fixtures if f["op"] == op and json.dumps(f.get("params") or {}, sort_keys=True) == p_json), None)',
      '        if match is None:',
      '            match = next((f for f in self._fixtures if f["op"] == op), None)',
      '        if match is not None:',
      '            if not match.get("expectOk", True):',
      `                raise ${p}ProviderError(str(match.get("errorCode") or "INTERNAL"), str(match.get("errorMessage") or "Fixture failure"))`,
      '            return match.get("result")',
      `        raise ${p}ProviderError("UNSUPPORTED_OP", f'No mock fixture or handler for op "{op}"')`,
      '',
    ];
    void ctx;
    return lines.join('\n');
  }

  emitTckSuite(ir: ContractIR, ctx: EmitterContext): string {
    const p = ir.contract.pascalName;
    const cSnake = toSnakeCase(p);
    const header = ctx.options.headerComment ?? `"""Auto-generated unittest TCK suite for ${ir.contract.id} (v${ir.contract.version})."""`;
    const validatorFns = ir.operations.map((op) => `validate_${cSnake}_${toSnakeCase(op.pascalName)}_result`);
    const lines: string[] = [
      header,
      'from __future__ import annotations',
      '',
      'import io',
      'import json',
      'import sys',
      'import unittest',
      '',
      'try:',
      `    from .mock import Mock${p}Provider, ${p.toUpperCase()}_FIXTURES`,
      `    from .provider import ${p}ProviderError`,
      '    from .client import Default' + p + 'Client',
      ...(validatorFns.length > 0 ? [`    from .validators import ${validatorFns.join(', ')}`] : []),
      'except ImportError:',
      `    from mock import Mock${p}Provider, ${p.toUpperCase()}_FIXTURES`,
      `    from provider import ${p}ProviderError`,
      '    from client import Default' + p + 'Client',
      ...(validatorFns.length > 0 ? [`    from validators import ${validatorFns.join(', ')}`] : []),
      '',
      'VALIDATORS = {',
      ...ir.operations.map((op) => `    ${pyLit(op.name)}: validate_${cSnake}_${toSnakeCase(op.pascalName)}_result,`),
      '}',
      '',
      `class Test${p}Contract(unittest.TestCase):`,
      '    def test_mock_satisfies_tck_fixtures_and_validators(self) -> None:',
      `        mock = Mock${p}Provider()`,
      `        for fix in ${p.toUpperCase()}_FIXTURES:`,
      '            if fix.get("expectOk", True):',
      '                op = str(fix["op"])',
      '                params = dict(fix.get("params") or {})',
      '                res = mock.handle(op, params)',
      '                self.assertIsNotNone(res)',
      '                validator = VALIDATORS.get(op)',
      '                if validator is not None:',
      '                    errs = validator(res, op)',
      '                    self.assertEqual(errs, [], f"Schema errors for {op}: {errs}")',
      '',
      '    def test_unknown_op_raises_unsupported_op(self) -> None:',
      `        mock = Mock${p}Provider()`,
      `        with self.assertRaises(${p}ProviderError) as ctx:`,
      '            mock.handle("__tck_nonexistent_op__", {})',
      '        self.assertEqual(ctx.exception.code, "UNSUPPORTED_OP")',
      '',
      '    def test_client_and_stdio_roundtrip(self) -> None:',
      `        mock = Mock${p}Provider()`,
      '        class _DirectInvoker:',
      '            def invoke(self, op: str, params: dict[str, object]) -> dict[str, object]:',
      '                return {"ok": True, "result": mock.handle(op, params)}',
      `        client = Default${p}Client(_DirectInvoker())`,
      `        first_fix = next((f for f in ${p.toUpperCase()}_FIXTURES if f.get("expectOk", True)), None)`,
      '        if first_fix is not None:',
      '            out = client.invoke(str(first_fix["op"]), dict(first_fix.get("params") or {}))',
      '            self.assertTrue(out["ok"])',
      '            req = {"spi": "0.2", "id": "tck-1", "contract": ' + pyLit(ir.contract.id) + ', "op": first_fix["op"], "params": first_fix.get("params") or {}}',
      '            old_in, old_out = sys.stdin, sys.stdout',
      '            try:',
      '                sys.stdin = io.StringIO(json.dumps(req) + "\\n")',
      '                sys.stdout = io.StringIO()',
      '                mock.run_stdio("mock-py-provider")',
      '                resp = json.loads(sys.stdout.getvalue().strip())',
      '                self.assertTrue(resp["ok"])',
      '            finally:',
      '                sys.stdin, sys.stdout = old_in, old_out',
      '',
      'if __name__ == "__main__":',
      '    unittest.main()',
      '',
    ];
    void ctx;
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
      packageName: ctx.options.packageName ?? toSnakeCase(ir.contract.slug),
    };
    return {
      path: 'manifest.json',
      content: `${JSON.stringify(doc, null, 2)}\n`,
      kind: 'manifest',
    };
  }

  emitBundle(ir: ContractIR, options: CodegenOptions = {}): GeneratedArtifactBundle {
    const ctx: EmitterContext = { ir, options, renderType: renderPyType };
    const files: GeneratedFile[] = [
      { path: 'spi_kernel.py', content: renderPythonKernel(), kind: 'kernel' },
      { path: 'models.py', content: this.emitModelsFile(ir, ctx), kind: 'models' },
      { path: 'validators.py', content: this.emitValidatorsFile(ir, ctx), kind: 'validators' },
      { path: 'client.py', content: this.emitConsumerPort(ir, ctx), kind: 'client' },
      { path: 'provider.py', content: this.emitProviderBase(ir, ctx), kind: 'provider' },
    ];
    if (options.emitMocks !== false) {
      files.push({ path: 'mock.py', content: this.emitMockDouble(ir, ctx), kind: 'mock' });
    }
    if (options.emitTests !== false) {
      files.push({ path: 'test_contract.py', content: this.emitTckSuite(ir, ctx), kind: 'tck' });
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
