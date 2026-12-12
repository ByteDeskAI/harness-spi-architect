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
import { toPascalCase } from '../normalizer.mts';
import type {
  CodegenOptions,
  EmitterContext,
  GeneratedArtifactBundle,
  GeneratedFile,
  LanguageTarget,
} from '../target.mts';

function toGoFieldName(name: string): string {
  const p = toPascalCase(name);
  return /^[0-9]/.test(p) ? `F${p}` : p;
}

function toGoConstSuffix(val: string): string {
  const p = toPascalCase(val);
  return /^[0-9]/.test(p) ? `V${p}` : p;
}

function goLit(val: string): string {
  return JSON.stringify(val);
}

export function goModulePath(slug: string): string {
  return `example.com/harness-spi/${slug.replace(/[^a-zA-Z0-9._/-]+/g, '-')}`;
}

class GoTypeRenderer implements IrTypeVisitor<string> {
  visitPrimitive(type: IrPrimitiveType): string {
    switch (type.primitive) {
      case 'string':
        return 'string';
      case 'number':
        return 'float64';
      case 'integer':
        return 'int64';
      case 'boolean':
        return 'bool';
      case 'null':
      case 'unknown':
        return 'interface{}';
    }
  }

  visitRef(type: IrRefType): string {
    return type.name;
  }

  visitList(type: IrListType): string {
    return `[]${visitIrType(type.elementType, this)}`;
  }

  visitMap(type: IrMapType): string {
    return `map[string]${visitIrType(type.valueType, this)}`;
  }

  visitNullable(type: IrNullableType): string {
    const inner = visitIrType(type.innerType, this);
    if (inner.startsWith('[]') || inner.startsWith('map[') || inner === 'interface{}' || inner.startsWith('*')) {
      return inner;
    }
    return `*${inner}`;
  }

  visitUnion(_type: IrUnionType): string {
    return 'interface{}';
  }

  visitInlineStruct(_type: IrInlineStructType): string {
    return 'map[string]interface{}';
  }

  visitInlineEnum(_type: IrInlineEnumType): string {
    return 'string';
  }
}

const GO_TYPE_RENDERER = new GoTypeRenderer();

export function renderGoType(type: IrType): string {
  return visitIrType(type, GO_TYPE_RENDERER);
}

function renderGoStructFieldType(type: IrType, required: boolean, ctx: EmitterContext): string {
  const base = ctx.renderType(type);
  if (required) return base;
  if (base.startsWith('*') || base.startsWith('[]') || base.startsWith('map[') || base === 'interface{}') {
    return base;
  }
  return `*${base}`;
}

function renderGoFieldValidator(expr: string, type: IrType, pathExpr: string, indent: string): string[] {
  const lines: string[] = [];
  switch (type.kind) {
    case 'primitive': {
      switch (type.primitive) {
        case 'string':
          lines.push(`${indent}if _, ok := ${expr}.(string); !ok {`);
          lines.push(`${indent}\terrors = append(errors, fmt.Sprintf("%s: expected string", ${pathExpr}))`);
          lines.push(`${indent}}`);
          break;
        case 'number':
          lines.push(`${indent}if !isGoJSONNumber(${expr}) {`);
          lines.push(`${indent}\terrors = append(errors, fmt.Sprintf("%s: expected number", ${pathExpr}))`);
          lines.push(`${indent}}`);
          break;
        case 'integer':
          lines.push(`${indent}if !isGoJSONInteger(${expr}) {`);
          lines.push(`${indent}\terrors = append(errors, fmt.Sprintf("%s: expected integer", ${pathExpr}))`);
          lines.push(`${indent}}`);
          break;
        case 'boolean':
          lines.push(`${indent}if _, ok := ${expr}.(bool); !ok {`);
          lines.push(`${indent}\terrors = append(errors, fmt.Sprintf("%s: expected boolean", ${pathExpr}))`);
          lines.push(`${indent}}`);
          break;
        case 'null':
          lines.push(`${indent}if ${expr} != nil {`);
          lines.push(`${indent}\terrors = append(errors, fmt.Sprintf("%s: expected null", ${pathExpr}))`);
          lines.push(`${indent}}`);
          break;
        case 'unknown':
          break;
      }
      return lines;
    }
    case 'ref':
      lines.push(`${indent}errors = append(errors, Validate${type.name}(${expr}, ${pathExpr})...)`);
      return lines;
    case 'list': {
      const itemLines = renderGoFieldValidator('item', type.elementType, `fmt.Sprintf("%s[%d]", ${pathExpr}, idx)`, `${indent}\t\t`);
      if (itemLines.length > 0) {
        lines.push(`${indent}if arr, ok := ${expr}.([]interface{}); !ok {`);
        lines.push(`${indent}\terrors = append(errors, fmt.Sprintf("%s: expected array", ${pathExpr}))`);
        lines.push(`${indent}} else {`);
        lines.push(`${indent}\tfor idx, item := range arr {`);
        lines.push(...itemLines);
        lines.push(`${indent}\t}`);
        lines.push(`${indent}}`);
      } else {
        lines.push(`${indent}if _, ok := ${expr}.([]interface{}); !ok {`);
        lines.push(`${indent}\terrors = append(errors, fmt.Sprintf("%s: expected array", ${pathExpr}))`);
        lines.push(`${indent}}`);
      }
      return lines;
    }
    case 'map': {
      const valLines = renderGoFieldValidator('v', type.valueType, `fmt.Sprintf("%s.%s", ${pathExpr}, k)`, `${indent}\t\t`);
      if (valLines.length > 0) {
        lines.push(`${indent}if mp, ok := ${expr}.(map[string]interface{}); !ok {`);
        lines.push(`${indent}\terrors = append(errors, fmt.Sprintf("%s: expected object map", ${pathExpr}))`);
        lines.push(`${indent}} else {`);
        lines.push(`${indent}\tfor k, v := range mp {`);
        lines.push(...valLines);
        lines.push(`${indent}\t}`);
        lines.push(`${indent}}`);
      } else {
        lines.push(`${indent}if _, ok := ${expr}.(map[string]interface{}); !ok {`);
        lines.push(`${indent}\terrors = append(errors, fmt.Sprintf("%s: expected object map", ${pathExpr}))`);
        lines.push(`${indent}}`);
      }
      return lines;
    }
    case 'nullable': {
      const innerLines = renderGoFieldValidator(expr, type.innerType, pathExpr, `${indent}\t`);
      if (innerLines.length > 0) {
        lines.push(`${indent}if ${expr} != nil {`);
        lines.push(...innerLines);
        lines.push(`${indent}}`);
      }
      return lines;
    }
    case 'inline-enum': {
      if (type.open) {
        lines.push(`${indent}if _, ok := ${expr}.(string); !ok {`);
        lines.push(`${indent}\terrors = append(errors, fmt.Sprintf("%s: expected string", ${pathExpr}))`);
        lines.push(`${indent}}`);
      } else {
        const vals = type.values.map((v) => goLit(v)).join(', ');
        lines.push(`${indent}if s, ok := ${expr}.(string); !ok || !containsString([]string{${vals}}, s) {`);
        lines.push(`${indent}\terrors = append(errors, fmt.Sprintf("%s: expected one of [${type.values.join(', ')}]", ${pathExpr}))`);
        lines.push(`${indent}}`);
      }
      return lines;
    }
    case 'union':
    case 'inline-struct':
      return lines;
  }
}

export function renderGoKernel(packageName = 'spi'): string {
  return `package ${packageName}

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

const SpiVersion = "0.2"

var (
	semverRe     = regexp.MustCompile("^(0|[1-9]\\\\d*)\\\\.(0|[1-9]\\\\d*)\\\\.(0|[1-9]\\\\d*)(?:-((?:0|[1-9]\\\\d*|\\\\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\\\\.(?:0|[1-9]\\\\d*|\\\\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\\\\+([0-9a-zA-Z-]+(?:\\\\.[0-9a-zA-Z-]+)*))?$")
	partialVerRe = regexp.MustCompile("^v?([0-9]+|x|X|\\\\*)(?:\\\\.([0-9]+|x|X|\\\\*)(?:\\\\.([0-9]+|x|X|\\\\*)(?:-([0-9A-Za-z.-]+))?(?:\\\\+([0-9A-Za-z.-]+))?)?)?$")
	compTokenRe  = regexp.MustCompile("^(<=|>=|<|>|=|\\\\^|~)?(.+)$")
	epochRe      = regexp.MustCompile("^(?:([1-9]\\\\d*)|0\\\\.(0|[1-9]\\\\d*))$")
	digitsOnlyRe = regexp.MustCompile("^[0-9]+$")
	nonAlphaRe   = regexp.MustCompile("[^A-Za-z0-9]+")
)

type SpiProviderError struct {
	Code      string \`json:"code"\`
	Message   string \`json:"message"\`
	Retryable bool   \`json:"retryable,omitempty"\`
}

func (e *SpiProviderError) Error() string {
	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}

type ParsedSemver struct {
	Major      int
	Minor      int
	Patch      int
	Prerelease []string
	Build      []string
	Raw        string
}

type semverComparator struct {
	op       string
	ver      ParsedSemver
	wildcard bool
}

func ParseSemver(raw string) (*ParsedSemver, bool) {
	s := strings.TrimSpace(raw)
	m := semverRe.FindStringSubmatch(s)
	if m == nil {
		return nil, false
	}
	maj, _ := strconv.Atoi(m[1])
	min, _ := strconv.Atoi(m[2])
	pat, _ := strconv.Atoi(m[3])
	var pre []string
	if m[4] != "" {
		pre = strings.Split(m[4], ".")
	}
	var bld []string
	if m[5] != "" {
		bld = strings.Split(m[5], ".")
	}
	return &ParsedSemver{Major: maj, Minor: min, Patch: pat, Prerelease: pre, Build: bld, Raw: s}, true
}

func comparePre(a, b []string) int {
	n := len(a)
	if len(b) > n {
		n = len(b)
	}
	for i := 0; i < n; i++ {
		if i >= len(a) {
			return -1
		}
		if i >= len(b) {
			return 1
		}
		ai, bi := a[i], b[i]
		if ai == bi {
			continue
		}
		aNum := digitsOnlyRe.MatchString(ai)
		bNum := digitsOnlyRe.MatchString(bi)
		if aNum && bNum {
			na, _ := strconv.Atoi(ai)
			nb, _ := strconv.Atoi(bi)
			if na < nb {
				return -1
			}
			return 1
		}
		if aNum {
			return -1
		}
		if bNum {
			return 1
		}
		if ai < bi {
			return -1
		}
		return 1
	}
	return 0
}

func CompareSemverParsed(pa, pb ParsedSemver) int {
	if pa.Major != pb.Major {
		if pa.Major < pb.Major {
			return -1
		}
		return 1
	}
	if pa.Minor != pb.Minor {
		if pa.Minor < pb.Minor {
			return -1
		}
		return 1
	}
	if pa.Patch != pb.Patch {
		if pa.Patch < pb.Patch {
			return -1
		}
		return 1
	}
	if len(pa.Prerelease) == 0 && len(pb.Prerelease) == 0 {
		return 0
	}
	if len(pa.Prerelease) == 0 {
		return 1
	}
	if len(pb.Prerelease) == 0 {
		return -1
	}
	return comparePre(pa.Prerelease, pb.Prerelease)
}

func CompareSemver(a, b string) int {
	pa, okA := ParseSemver(a)
	pb, okB := ParseSemver(b)
	if !okA || !okB {
		return 0
	}
	return CompareSemverParsed(*pa, *pb)
}

func SemverEpoch(version string) string {
	sv, ok := ParseSemver(version)
	if !ok {
		return ""
	}
	if sv.Major > 0 {
		return strconv.Itoa(sv.Major)
	}
	return fmt.Sprintf("0.%d", sv.Minor)
}

func parseContractEpoch(contractID string) (string, int, int, bool) {
	s := strings.TrimSpace(contractID)
	at := strings.LastIndex(s, "@")
	if at <= 0 {
		return "", 0, 0, false
	}
	ep := s[at+1:]
	m := epochRe.FindStringSubmatch(ep)
	if m == nil {
		return "", 0, 0, false
	}
	if m[1] != "" {
		maj, _ := strconv.Atoi(m[1])
		return ep, maj, -1, true
	}
	min, _ := strconv.Atoi(m[2])
	return ep, 0, min, true
}

func ChannelToDefaultVersion(contractID string) string {
	_, maj, min, ok := parseContractEpoch(contractID)
	if !ok {
		return ""
	}
	if maj > 0 {
		return fmt.Sprintf("%d.0.0", maj)
	}
	return fmt.Sprintf("0.%d.0", min)
}

func ContractVersionMatchesChannel(contractID, version string) bool {
	_, maj, min, ok := parseContractEpoch(contractID)
	sv, okV := ParseSemver(version)
	if !ok || !okV {
		return false
	}
	if maj > 0 {
		return sv.Major == maj
	}
	return sv.Major == 0 && sv.Minor == min
}

func isWildPart(p string) bool {
	return p == "" || p == "*" || p == "x" || p == "X"
}

type partialVer struct {
	majWild, minWild, patWild bool
	maj, min, pat             int
	pre                       []string
}

func parsePartial(raw string) (*partialVer, bool) {
	m := partialVerRe.FindStringSubmatch(strings.TrimSpace(raw))
	if m == nil {
		return nil, false
	}
	mw, nw, pw := isWildPart(m[1]), isWildPart(m[2]), isWildPart(m[3])
	var maj, min, pat int
	if !mw {
		maj, _ = strconv.Atoi(m[1])
	}
	if !nw {
		min, _ = strconv.Atoi(m[2])
	}
	if !pw {
		pat, _ = strconv.Atoi(m[3])
	}
	var pre []string
	if m[4] != "" {
		pre = strings.Split(m[4], ".")
	}
	return &partialVer{mw, nw, pw, maj, min, pat, pre}, true
}

func expandToken(token string) ([]semverComparator, bool) {
	t := strings.TrimSpace(token)
	if t == "" || t == "*" || t == "x" || t == "X" {
		return []semverComparator{{op: ">=", wildcard: true}}, true
	}
	m := compTokenRe.FindStringSubmatch(t)
	if m == nil {
		return nil, false
	}
	op := m[1]
	if op == "" {
		op = "="
	}
	p, ok := parsePartial(m[2])
	if !ok {
		return nil, false
	}
	if op == "^" {
		if p.majWild {
			return []semverComparator{{op: ">=", wildcard: true}}, true
		}
		lower := ParsedSemver{Major: p.maj, Minor: p.min, Patch: p.pat, Prerelease: p.pre}
		var upper ParsedSemver
		if p.maj > 0 {
			upper = ParsedSemver{Major: p.maj + 1}
		} else if !p.minWild && p.min > 0 {
			upper = ParsedSemver{Major: 0, Minor: p.min + 1}
		} else if !p.minWild && !p.patWild {
			upper = ParsedSemver{Major: 0, Minor: 0, Patch: p.pat + 1}
		} else if !p.minWild {
			upper = ParsedSemver{Major: 0, Minor: 1}
		} else {
			upper = ParsedSemver{Major: 1}
		}
		return []semverComparator{{op: ">=", ver: lower}, {op: "<", ver: upper}}, true
	}
	if op == "~" {
		if p.majWild {
			return []semverComparator{{op: ">=", wildcard: true}}, true
		}
		lower := ParsedSemver{Major: p.maj, Minor: p.min, Patch: p.pat, Prerelease: p.pre}
		upper := ParsedSemver{Major: p.maj, Minor: p.min + 1}
		if p.minWild {
			upper = ParsedSemver{Major: p.maj + 1}
		}
		return []semverComparator{{op: ">=", ver: lower}, {op: "<", ver: upper}}, true
	}
	if p.majWild {
		if op == "=" || op == ">=" || op == "<=" {
			return []semverComparator{{op: ">=", wildcard: true}}, true
		}
		return nil, false
	}
	if p.minWild {
		switch op {
		case "=":
			return []semverComparator{{op: ">=", ver: ParsedSemver{Major: p.maj}}, {op: "<", ver: ParsedSemver{Major: p.maj + 1}}}, true
		case ">":
			return []semverComparator{{op: ">=", ver: ParsedSemver{Major: p.maj + 1}}}, true
		case "<=":
			return []semverComparator{{op: "<", ver: ParsedSemver{Major: p.maj + 1}}}, true
		default:
			return []semverComparator{{op: op, ver: ParsedSemver{Major: p.maj}}}, true
		}
	}
	if p.patWild {
		switch op {
		case "=":
			return []semverComparator{{op: ">=", ver: ParsedSemver{Major: p.maj, Minor: p.min}}, {op: "<", ver: ParsedSemver{Major: p.maj, Minor: p.min + 1}}}, true
		case ">":
			return []semverComparator{{op: ">=", ver: ParsedSemver{Major: p.maj, Minor: p.min + 1}}}, true
		case "<=":
			return []semverComparator{{op: "<", ver: ParsedSemver{Major: p.maj, Minor: p.min + 1}}}, true
		default:
			return []semverComparator{{op: op, ver: ParsedSemver{Major: p.maj, Minor: p.min}}}, true
		}
	}
	return []semverComparator{{op: op, ver: ParsedSemver{Major: p.maj, Minor: p.min, Patch: p.pat, Prerelease: p.pre}}}, true
}

func parseSemverRange(rangeStr string) ([][]semverComparator, bool) {
	if strings.TrimSpace(rangeStr) == "" {
		return nil, false
	}
	parts := strings.Split(rangeStr, "||")
	var sets [][]semverComparator
	for _, rawSet := range parts {
		s := strings.TrimSpace(rawSet)
		if s == "" {
			return nil, false
		}
		if hy := strings.Split(s, " - "); len(hy) == 2 && !strings.Contains(hy[0], " ") && !strings.Contains(hy[1], " ") {
			low, okL := parsePartial(hy[0])
			high, okH := parsePartial(hy[1])
			if !okL || !okH || low.majWild || high.majWild {
				return nil, false
			}
			comps := []semverComparator{{op: ">=", ver: ParsedSemver{Major: low.maj, Minor: low.min, Patch: low.pat, Prerelease: low.pre}}}
			if high.minWild {
				comps = append(comps, semverComparator{op: "<", ver: ParsedSemver{Major: high.maj + 1}})
			} else if high.patWild {
				comps = append(comps, semverComparator{op: "<", ver: ParsedSemver{Major: high.maj, Minor: high.min + 1}})
			} else {
				comps = append(comps, semverComparator{op: "<=", ver: ParsedSemver{Major: high.maj, Minor: high.min, Patch: high.pat, Prerelease: high.pre}})
			}
			sets = append(sets, comps)
			continue
		}
		var comps []semverComparator
		for _, tok := range strings.Fields(s) {
			exp, ok := expandToken(tok)
			if !ok {
				return nil, false
			}
			comps = append(comps, exp...)
		}
		if len(comps) == 0 {
			return nil, false
		}
		sets = append(sets, comps)
	}
	return sets, true
}

func testComparator(sv ParsedSemver, c semverComparator) bool {
	if c.wildcard {
		return true
	}
	cmp := CompareSemverParsed(sv, c.ver)
	switch c.op {
	case "=":
		return cmp == 0
	case ">":
		return cmp > 0
	case ">=":
		return cmp >= 0
	case "<":
		return cmp < 0
	case "<=":
		return cmp <= 0
	default:
		return false
	}
}

func SatisfiesSemver(version, rangeStr string, includePrerelease bool) bool {
	sv, ok := ParseSemver(version)
	if !ok {
		return false
	}
	sets, okR := parseSemverRange(rangeStr)
	if !okR {
		return false
	}
	for _, comps := range sets {
		allMatch := true
		for _, c := range comps {
			if !testComparator(*sv, c) {
				allMatch = false
				break
			}
		}
		if !allMatch {
			continue
		}
		if !includePrerelease && len(sv.Prerelease) > 0 {
			allowed := false
			for _, c := range comps {
				if len(c.ver.Prerelease) > 0 && c.ver.Major == sv.Major && c.ver.Minor == sv.Minor && c.ver.Patch == sv.Patch {
					allowed = true
					break
				}
			}
			if !allowed {
				continue
			}
		}
		return true
	}
	return false
}

func ResolveSpiHome() string {
	if v := os.Getenv("HARNESS_SPI_HOME"); v != "" {
		abs, err := filepath.Abs(v)
		if err == nil {
			return abs
		}
		return v
	}
	if xdg := os.Getenv("XDG_CONFIG_HOME"); xdg != "" {
		return filepath.Join(xdg, "harness-spi")
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".config", "harness-spi")
}

func ContractSlug(contractID string) string {
	return strings.ReplaceAll(contractID, "/", "__")
}

func ContractToEnvVar(contractID string) string {
	at := strings.LastIndex(contractID, "@")
	if at <= 0 {
		cleaned := strings.Trim(nonAlphaRe.ReplaceAllString(contractID, "_"), "_")
		return "HARNESS_SPI_BIND_" + strings.ToUpper(cleaned)
	}
	base := contractID[:at]
	epoch := strings.ReplaceAll(contractID[at+1:], ".", "_")
	norm := strings.Trim(nonAlphaRe.ReplaceAllString(base, "_"), "_")
	return "HARNESS_SPI_BIND_" + strings.ToUpper(norm) + "_V" + epoch
}

func ExpandTilde(val string) string {
	home, _ := os.UserHomeDir()
	if val == "~" {
		return home
	}
	if strings.HasPrefix(val, "~/") {
		return filepath.Join(home, val[2:])
	}
	return val
}

type WireRequest struct {
	SPI             string                 \`json:"spi"\`
	ID              string                 \`json:"id"\`
	Contract        string                 \`json:"contract"\`
	ContractVersion string                 \`json:"contractVersion,omitempty"\`
	Op              string                 \`json:"op"\`
	Params          map[string]interface{} \`json:"params"\`
}

type WireResponse struct {
	SPI      string            \`json:"spi"\`
	ID       string            \`json:"id"\`
	OK       bool              \`json:"ok"\`
	Provider string            \`json:"provider"\`
	Result   interface{}       \`json:"result,omitempty"\`
	Error    *SpiProviderError \`json:"error,omitempty"\`
}

func EncodeNDJSON(v interface{}) ([]byte, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	return append(b, '\\n'), nil
}

func ParseNDJSONResponses(raw string) ([]WireResponse, error) {
	var out []WireResponse
	scanner := bufio.NewScanner(strings.NewReader(raw))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var resp WireResponse
		if err := json.Unmarshal([]byte(line), &resp); err != nil {
			return nil, err
		}
		out = append(out, resp)
	}
	return out, scanner.Err()
}

type BindingCandidate struct {
	ID              string   \`json:"id"\`
	ContractVersion string   \`json:"contractVersion"\`
	Enabled         bool     \`json:"enabled"\`
	Priority        int      \`json:"priority"\`
	Features        []string \`json:"features"\`
	PermissionsOK   bool     \`json:"permissionsOk"\`
	HealthOK        bool     \`json:"healthOk"\`
}

type BindingSpec struct {
	Preferred     []string \`json:"preferred,omitempty"\`
	Provider      string   \`json:"provider,omitempty"\`
	ContractRange string   \`json:"contractRange,omitempty"\`
	Order         []string \`json:"order,omitempty"\`
	Disabled      []string \`json:"disabled,omitempty"\`
}

type ResolutionResult struct {
	Contract    string
	Cardinality string
	Tier        string
	Directive   string
	SelectedIDs []string
}

func hasAllFeatures(have, need []string) bool {
	if len(need) == 0 {
		return true
	}
	set := make(map[string]bool, len(have))
	for _, f := range have {
		set[f] = true
	}
	for _, f := range need {
		if !set[f] {
			return false
		}
	}
	return true
}

func ResolveCandidates(
	contractID string,
	candidates []BindingCandidate,
	cardinality string,
	envValue string,
	wsBind *BindingSpec,
	usrBind *BindingSpec,
	contractRange string,
	requiredFeatures []string,
) ResolutionResult {
	if envValue == "builtin" || envValue == "disabled" {
		return ResolutionResult{Contract: contractID, Cardinality: cardinality, Tier: "env", Directive: envValue}
	}
	var ranges []string
	if contractRange != "" {
		ranges = append(ranges, contractRange)
	}
	if wsBind != nil && wsBind.ContractRange != "" {
		ranges = append(ranges, wsBind.ContractRange)
	}
	if usrBind != nil && usrBind.ContractRange != "" {
		ranges = append(ranges, usrBind.ContractRange)
	}
	disabled := make(map[string]bool)
	if usrBind != nil {
		for _, id := range usrBind.Disabled {
			disabled[id] = true
		}
	}
	if wsBind != nil {
		for _, id := range wsBind.Disabled {
			disabled[id] = true
		}
	}

	var eligible []BindingCandidate
	for _, c := range candidates {
		ver := c.ContractVersion
		if ver == "" {
			ver = ChannelToDefaultVersion(contractID)
		}
		if !ContractVersionMatchesChannel(contractID, ver) || !c.Enabled || disabled[c.ID] || !c.PermissionsOK || !c.HealthOK {
			continue
		}
		rangeOK := true
		for _, r := range ranges {
			if !SatisfiesSemver(ver, r, false) {
				rangeOK = false
				break
			}
		}
		if !rangeOK || !hasAllFeatures(c.Features, requiredFeatures) {
			continue
		}
		c.ContractVersion = ver
		eligible = append(eligible, c)
	}

	sort.Slice(eligible, func(i, j int) bool {
		if eligible[i].Priority != eligible[j].Priority {
			return eligible[i].Priority > eligible[j].Priority
		}
		vc := CompareSemver(eligible[j].ContractVersion, eligible[i].ContractVersion)
		if vc != 0 {
			return vc < 0
		}
		return eligible[i].ID < eligible[j].ID
	})

	if cardinality == "singleton" {
		if envValue != "" {
			for _, e := range eligible {
				if e.ID == envValue {
					return ResolutionResult{Contract: contractID, Cardinality: cardinality, Tier: "env", Directive: envValue, SelectedIDs: []string{e.ID}}
				}
			}
		}
		if wsBind != nil {
			prefs := wsBind.Preferred
			if len(prefs) == 0 && wsBind.Provider != "" {
				prefs = []string{wsBind.Provider}
			}
			for _, pid := range prefs {
				if pid == "builtin" || pid == "disabled" {
					return ResolutionResult{Contract: contractID, Cardinality: cardinality, Tier: "workspace", Directive: pid}
				}
				for _, e := range eligible {
					if e.ID == pid {
						return ResolutionResult{Contract: contractID, Cardinality: cardinality, Tier: "workspace", Directive: pid, SelectedIDs: []string{e.ID}}
					}
				}
			}
		}
		if usrBind != nil && usrBind.Provider != "" {
			if usrBind.Provider == "builtin" || usrBind.Provider == "disabled" {
				return ResolutionResult{Contract: contractID, Cardinality: cardinality, Tier: "user-binding", Directive: usrBind.Provider}
			}
			for _, e := range eligible {
				if e.ID == usrBind.Provider {
					return ResolutionResult{Contract: contractID, Cardinality: cardinality, Tier: "user-binding", Directive: usrBind.Provider, SelectedIDs: []string{e.ID}}
				}
			}
		}
		if len(eligible) > 0 {
			return ResolutionResult{Contract: contractID, Cardinality: cardinality, Tier: "auto-priority", Directive: eligible[0].ID, SelectedIDs: []string{eligible[0].ID}}
		}
		return ResolutionResult{Contract: contractID, Cardinality: cardinality, Tier: "fallback", Directive: "builtin"}
	}

	var explicitOrder []string
	tier := "auto-priority"
	if envValue != "" {
		for _, tok := range strings.Split(envValue, ",") {
			if t := strings.TrimSpace(tok); t != "" {
				explicitOrder = append(explicitOrder, t)
			}
		}
		tier = "env"
	} else if wsBind != nil && len(wsBind.Order) > 0 {
		explicitOrder = wsBind.Order
		tier = "workspace"
	} else if usrBind != nil && len(usrBind.Order) > 0 {
		explicitOrder = usrBind.Order
		tier = "user-binding"
	}

	ordered := make([]string, 0, len(eligible))
	if len(explicitOrder) > 0 {
		byID := make(map[string]bool, len(eligible))
		for _, e := range eligible {
			byID[e.ID] = true
		}
		seen := make(map[string]bool)
		for _, pid := range explicitOrder {
			if byID[pid] && !seen[pid] {
				ordered = append(ordered, pid)
				seen[pid] = true
			}
		}
		for _, e := range eligible {
			if !seen[e.ID] {
				ordered = append(ordered, e.ID)
			}
		}
	} else {
		for _, e := range eligible {
			ordered = append(ordered, e.ID)
		}
		if len(ordered) == 0 {
			tier = "fallback"
		}
	}
	dir := "none"
	if len(ordered) > 0 {
		dir = strings.Join(ordered, ",")
	}
	return ResolutionResult{Contract: contractID, Cardinality: cardinality, Tier: tier, Directive: dir, SelectedIDs: ordered}
}

type PipelineStageInput struct {
	ID           string
	OK           bool
	Decision     string
	Reason       string
	RuleID       string
	ErrorCode    string
	ErrorMessage string
}

type PipelineOutcome struct {
	OK               bool
	ShortCircuited   bool
	Decision         string
	Reason           string
	RuleID           string
	Provider         string
	FailClosed       bool
	ExecutedCount    int
}

func ExecutePipelineFailFastDeny(stages []PipelineStageInput, failMode string) PipelineOutcome {
	rank := map[string]int{"allow": 0, "ask": 1, "deny": 2}
	finalDec := "allow"
	var winReason, winRule, winProv string
	executed := 0
	for _, st := range stages {
		executed++
		if !st.OK {
			if failMode == "fail-closed" {
				return PipelineOutcome{
					OK:             true,
					ShortCircuited: true,
					Decision:       "deny",
					Reason:         fmt.Sprintf("Stage %q failed (%s): %s", st.ID, failMode, st.ErrorMessage),
					Provider:       st.ID,
					FailClosed:     true,
					ExecutedCount:  executed,
				}
			}
			continue
		}
		dec := strings.ToLower(st.Decision)
		switch dec {
		case "deny", "forbidden":
			dec = "deny"
		case "ask", "prompt":
			dec = "ask"
		default:
			dec = "allow"
		}
		if rank[dec] > rank[finalDec] {
			finalDec = dec
			winReason = st.Reason
			winRule = st.RuleID
			winProv = st.ID
		}
		if dec == "deny" {
			return PipelineOutcome{
				OK:             true,
				ShortCircuited: true,
				Decision:       "deny",
				Reason:         st.Reason,
				RuleID:         st.RuleID,
				Provider:       st.ID,
				ExecutedCount:  executed,
			}
		}
	}
	return PipelineOutcome{
		OK:             true,
		ShortCircuited: false,
		Decision:       finalDec,
		Reason:         winReason,
		RuleID:         winRule,
		Provider:       winProv,
		ExecutedCount:  executed,
	}
}

type CollectionContribInput struct {
	ID        string
	OK        bool
	ErrorCode string
}

type CollectionOutcome struct {
	OK         bool
	SuccessIDs []string
	ErrorIDs   []string
}

func ExecuteCollectionIsolated(items []CollectionContribInput) CollectionOutcome {
	out := CollectionOutcome{OK: true}
	for _, item := range items {
		if item.OK {
			out.SuccessIDs = append(out.SuccessIDs, item.ID)
		} else {
			out.ErrorIDs = append(out.ErrorIDs, item.ID)
		}
	}
	return out
}

func newReqID() string {
	var b [4]byte
	_, _ = rand.Read(b[:])
	return "req_" + hex.EncodeToString(b[:])
}

func InvokeExecCommand(command string, args []string, contractID, op string, params map[string]interface{}, timeoutMs int) (*WireResponse, error) {
	if timeoutMs <= 0 {
		timeoutMs = 3000
	}
	req := WireRequest{
		SPI:      SpiVersion,
		ID:       newReqID(),
		Contract: contractID,
		Op:       op,
		Params:   params,
	}
	payload, err := EncodeNDJSON(req)
	if err != nil {
		return nil, err
	}
	cmd := exec.Command(command, args...)
	cmd.Stdin = bytes.NewReader(payload)
	var outBuf, errBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &errBuf
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case waitErr := <-done:
		resps, parseErr := ParseNDJSONResponses(outBuf.String())
		if parseErr == nil && len(resps) > 0 {
			r := resps[len(resps)-1]
			return &r, nil
		}
		if waitErr != nil {
			return nil, fmt.Errorf("%v: %s", waitErr, strings.TrimSpace(errBuf.String()))
		}
		return nil, fmt.Errorf("empty response from %s", command)
	case <-time.After(time.Duration(timeoutMs) * time.Millisecond):
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		return nil, fmt.Errorf("exec timeout after %dms", timeoutMs)
	}
}

func InvokeUnixIPC(socketPath, contractID, op string, params map[string]interface{}, timeoutMs int) (*WireResponse, error) {
	if timeoutMs <= 0 {
		timeoutMs = 1500
	}
	conn, err := net.DialTimeout("unix", ExpandTilde(socketPath), time.Duration(timeoutMs)*time.Millisecond)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(time.Duration(timeoutMs) * time.Millisecond))
	req := WireRequest{SPI: SpiVersion, ID: newReqID(), Contract: contractID, Op: op, Params: params}
	payload, err := EncodeNDJSON(req)
	if err != nil {
		return nil, err
	}
	if _, err := conn.Write(payload); err != nil {
		return nil, err
	}
	line, err := bufio.NewReader(conn).ReadString('\\n')
	if err != nil {
		return nil, err
	}
	var resp WireResponse
	if err := json.Unmarshal([]byte(strings.TrimSpace(line)), &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

type OpHandler func(params map[string]interface{}) (interface{}, error)

func RunExecProvider(providerID string, handlers map[string]OpHandler) {
	scanner := bufio.NewScanner(os.Stdin)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var req WireRequest
		if err := json.Unmarshal([]byte(line), &req); err != nil {
			b, _ := EncodeNDJSON(WireResponse{
				SPI: SpiVersion, ID: "req", OK: false, Provider: providerID,
				Error: &SpiProviderError{Code: "INVALID_REQUEST", Message: err.Error()},
			})
			_, _ = os.Stdout.Write(b)
			continue
		}
		if req.Op == "spi.ping" {
			b, _ := EncodeNDJSON(WireResponse{
				SPI: SpiVersion, ID: req.ID, OK: true, Provider: providerID,
				Result: map[string]interface{}{"pong": true},
			})
			_, _ = os.Stdout.Write(b)
			continue
		}
		fn, ok := handlers[req.Op]
		if !ok {
			b, _ := EncodeNDJSON(WireResponse{
				SPI: SpiVersion, ID: req.ID, OK: false, Provider: providerID,
				Error: &SpiProviderError{Code: "UNSUPPORTED_OP", Message: fmt.Sprintf("Unsupported op %q", req.Op)},
			})
			_, _ = os.Stdout.Write(b)
			continue
		}
		params := req.Params
		if params == nil {
			params = map[string]interface{}{}
		}
		res, err := fn(params)
		if err != nil {
			spiErr, isSpi := err.(*SpiProviderError)
			if !isSpi {
				spiErr = &SpiProviderError{Code: "INTERNAL", Message: err.Error()}
			}
			b, _ := EncodeNDJSON(WireResponse{
				SPI: SpiVersion, ID: req.ID, OK: false, Provider: providerID, Error: spiErr,
			})
			_, _ = os.Stdout.Write(b)
			continue
		}
		b, _ := EncodeNDJSON(WireResponse{
			SPI: SpiVersion, ID: req.ID, OK: true, Provider: providerID, Result: res,
		})
		_, _ = os.Stdout.Write(b)
	}
}
`;
}

export class GoTarget implements LanguageTarget {
  readonly id = 'go';
  readonly displayName = 'Go 1.22+ (stdlib)';
  readonly fileExtension = '.go';

  private pkg(options: CodegenOptions): string {
    return options.packageName && /^[a-z][a-z0-9_]*$/.test(options.packageName) ? options.packageName : 'spi';
  }

  mapPrimitive(type: IrPrimitiveType): string {
    return GO_TYPE_RENDERER.visitPrimitive(type);
  }

  emitStruct(model: IrNamedStructModel, ctx: EmitterContext): string {
    const lines: string[] = [];
    if (model.description) lines.push(`// ${model.description}`);
    lines.push(`type ${model.name} struct {`);
    for (const f of model.fields) {
      if (f.description) lines.push(`\t// ${f.description}`);
      const goType = renderGoStructFieldType(f.type, f.required, ctx);
      const tag = f.required ? `\`json:${goLit(f.name)}\`` : `\`json:${goLit(`${f.name},omitempty`)}\``;
      lines.push(`\t${toGoFieldName(f.name)} ${goType} ${tag}`);
    }
    lines.push('}');
    return lines.join('\n');
  }

  emitClosedEnum(model: IrClosedEnumModel): string {
    const lines: string[] = [];
    if (model.description) lines.push(`// ${model.description}`);
    lines.push(`type ${model.name} string`);
    lines.push('');
    lines.push('const (');
    for (const v of model.values) {
      lines.push(`\t${model.name}${toGoConstSuffix(v)} ${model.name} = ${goLit(v)}`);
    }
    lines.push(')');
    lines.push('');
    const vals = model.values.map((v) => `${model.name}${toGoConstSuffix(v)}`).join(', ');
    lines.push(`var ${model.name}Values = []${model.name}{${vals}}`);
    return lines.join('\n');
  }

  emitOpenEnum(model: IrOpenEnumModel): string {
    const lines: string[] = [];
    if (model.description) lines.push(`// ${model.description}`);
    lines.push(`type ${model.name} string`);
    lines.push('');
    lines.push('const (');
    for (const v of model.values) {
      lines.push(`\t${model.name}${toGoConstSuffix(v)} ${model.name} = ${goLit(v)}`);
    }
    lines.push(')');
    lines.push('');
    const vals = model.values.map((v) => goLit(v)).join(', ');
    lines.push(`var Known${model.name}Values = []string{${vals}}`);
    return lines.join('\n');
  }

  emitTaggedUnion(model: IrTaggedUnionModel, _ctx: EmitterContext): string {
    const lines: string[] = [];
    if (model.description) lines.push(`// ${model.description}`);
    lines.push(`type ${model.name} interface{}`);
    return lines.join('\n');
  }

  emitValidator(model: IrModel): string {
    const fn = `Validate${model.name}`;
    const lines: string[] = [];
    if (model.kind === 'closed-enum') {
      const vals = model.values.map((v) => goLit(v)).join(', ');
      lines.push(`func ${fn}(value interface{}, path string) []string {`);
      lines.push(`\ts, ok := value.(string)`);
      lines.push(`\tif !ok || !containsString([]string{${vals}}, s) {`);
      lines.push(`\t\treturn []string{fmt.Sprintf("%s: expected one of [${model.values.join(', ')}]", path)}`);
      lines.push('\t}');
      lines.push('\treturn nil');
      lines.push('}');
      return lines.join('\n');
    }
    if (model.kind === 'open-enum') {
      lines.push(`func ${fn}(value interface{}, path string) []string {`);
      lines.push('\tif _, ok := value.(string); !ok {');
      lines.push('\t\treturn []string{fmt.Sprintf("%s: expected string", path)}');
      lines.push('\t}');
      lines.push('\treturn nil');
      lines.push('}');
      return lines.join('\n');
    }
    if (model.kind === 'tagged-union') {
      lines.push(`func ${fn}(value interface{}, path string) []string {`);
      lines.push('\tif _, ok := value.(map[string]interface{}); !ok {');
      lines.push('\t\treturn []string{fmt.Sprintf("%s: expected object", path)}');
      lines.push('\t}');
      lines.push('\treturn nil');
      lines.push('}');
      return lines.join('\n');
    }

    lines.push(`func ${fn}(value interface{}, path string) []string {`);
    lines.push('\tm, ok := value.(map[string]interface{})');
    lines.push('\tif !ok {');
    lines.push('\t\treturn []string{fmt.Sprintf("%s: expected object", path)}');
    lines.push('\t}');
    lines.push('\tvar errors []string');
    for (const f of model.fields) {
      const k = goLit(f.name);
      lines.push(`\tif v, exists := m[${k}]; !exists {`);
      if (f.required) {
        lines.push(`\t\terrors = append(errors, fmt.Sprintf("%s: missing required property ${f.name}", path))`);
      }
      lines.push('\t} else {');
      if (f.required && f.type.kind !== 'nullable') {
        lines.push(...renderGoFieldValidator('v', f.type, `fmt.Sprintf("%s.${f.name}", path)`, '\t\t'));
      } else {
        lines.push('\t\tif v != nil {');
        const inner = f.type.kind === 'nullable' ? f.type.innerType : f.type;
        lines.push(...renderGoFieldValidator('v', inner, `fmt.Sprintf("%s.${f.name}", path)`, '\t\t\t'));
        lines.push('\t\t}');
      }
      lines.push('\t}');
    }
    if (model.additionalProperties && typeof model.additionalProperties === 'object') {
      const known = model.fields.map((f) => `${goLit(f.name)}: true`).join(', ');
      lines.push(`\tknown := map[string]bool{${known}}`);
      lines.push('\tfor k, v := range m {');
      lines.push('\t\tif known[k] {');
      lines.push('\t\t\tcontinue');
      lines.push('\t\t}');
      lines.push(...renderGoFieldValidator('v', model.additionalProperties, 'fmt.Sprintf("%s.%s", path, k)', '\t\t'));
      lines.push('\t}');
    }
    lines.push('\treturn errors');
    lines.push('}');
    return lines.join('\n');
  }

  emitModelsFile(ir: ContractIR, ctx: EmitterContext): string {
    const pkg = this.pkg(ctx.options);
    const p = ir.contract.pascalName;
    const header = ctx.options.headerComment ?? `// Auto-generated Go 1.22+ models for ${ir.contract.id} (v${ir.contract.version}).`;
    const parts: string[] = [header, `package ${pkg}`, ''];
    parts.push(`const (`);
    parts.push(`\t${p}ContractID = ${goLit(ir.contract.id)}`);
    parts.push(`\t${p}ContractVersion = ${goLit(ir.contract.version)}`);
    parts.push(')');
    parts.push('');
    for (const model of ir.models) {
      if (model.kind === 'named-struct') parts.push(this.emitStruct(model, ctx), '');
      else if (model.kind === 'closed-enum') parts.push(this.emitClosedEnum(model), '');
      else if (model.kind === 'open-enum') parts.push(this.emitOpenEnum(model), '');
      else if (model.kind === 'tagged-union') parts.push(this.emitTaggedUnion(model, ctx), '');
    }
    return parts.join('\n');
  }

  emitValidatorsFile(ir: ContractIR, ctx: EmitterContext): string {
    const pkg = this.pkg(ctx.options);
    const header = ctx.options.headerComment ?? `// Auto-generated Go validators for ${ir.contract.id} (v${ir.contract.version}).`;
    const lines: string[] = [
      header,
      `package ${pkg}`,
      '',
      'import (',
      '\t"fmt"',
      '\t"math"',
      ')',
      '',
      'var _ = fmt.Sprintf',
      '',
      'func containsString(haystack []string, needle string) bool {',
      '\tfor _, s := range haystack {',
      '\t\tif s == needle {',
      '\t\t\treturn true',
      '\t\t}',
      '\t}',
      '\treturn false',
      '}',
      '',
      'func isGoJSONNumber(v interface{}) bool {',
      '\tswitch n := v.(type) {',
      '\tcase float64:',
      '\t\treturn !math.IsNaN(n) && !math.IsInf(n, 0)',
      '\tcase int, int64:',
      '\t\treturn true',
      '\tdefault:',
      '\t\treturn false',
      '\t}',
      '}',
      '',
      'func isGoJSONInteger(v interface{}) bool {',
      '\tswitch n := v.(type) {',
      '\tcase float64:',
      '\t\treturn !math.IsNaN(n) && !math.IsInf(n, 0) && math.Trunc(n) == n',
      '\tcase int, int64:',
      '\t\treturn true',
      '\tdefault:',
      '\t\treturn false',
      '\t}',
      '}',
      '',
    ];
    const emitted = new Set<string>();
    for (const model of ir.models) {
      emitted.add(`Validate${model.name}`);
      lines.push(this.emitValidator(model), '');
    }
    for (const op of ir.operations) {
      const paramsFn = `Validate${ir.contract.pascalName}${op.pascalName}Params`;
      if (!emitted.has(paramsFn)) {
        emitted.add(paramsFn);
        lines.push(`func ${paramsFn}(value interface{}, path string) []string {`);
        if (op.paramsModelName) {
          lines.push(`\treturn Validate${op.paramsModelName}(value, path)`);
        } else {
          lines.push('\tvar errors []string');
          lines.push(...renderGoFieldValidator('value', op.paramsType, 'path', '\t'));
          lines.push('\treturn errors');
        }
        lines.push('}', '');
      }
      const fn = `Validate${ir.contract.pascalName}${op.pascalName}Result`;
      if (emitted.has(fn)) continue;
      emitted.add(fn);
      lines.push(`func ${fn}(value interface{}, path string) []string {`);
      if (op.resultModelName) {
        lines.push(`\treturn Validate${op.resultModelName}(value, path)`);
      } else {
        lines.push('\tvar errors []string');
        lines.push(...renderGoFieldValidator('value', op.resultType, 'path', '\t'));
        lines.push('\treturn errors');
      }
      lines.push('}', '');
    }
    void ctx;
    return lines.join('\n');
  }

  emitConsumerPort(ir: ContractIR, ctx: EmitterContext): string {
    const pkg = this.pkg(ctx.options);
    const p = ir.contract.pascalName;
    const header = ctx.options.headerComment ?? `// Auto-generated Go consumer port & client for ${ir.contract.id}.`;
    const lines: string[] = [
      header,
      `package ${pkg}`,
      '',
    ];
    if (ir.operations.length > 0) {
      lines.push(
        'import (',
        '\t"encoding/json"',
        '\t"fmt"',
        '\t"strings"',
        ')',
        '',
      );
    }
    lines.push(
      `type ${p}TransportInvoker interface {`,
      '\tInvoke(op string, params map[string]interface{}) (*WireResponse, error)',
      '}',
      '',
      `type ${p}Client struct {`,
      `\tinvoker ${p}TransportInvoker`,
      '}',
      '',
      `func New${p}Client(invoker ${p}TransportInvoker) *${p}Client {`,
      `\treturn &${p}Client{invoker: invoker}`,
      '}',
      '',
      `func (c *${p}Client) Invoke(op string, params map[string]interface{}) (*WireResponse, error) {`,
      '\tif params == nil {',
      '\t\tparams = map[string]interface{}{}',
      '\t}',
      '\treturn c.invoker.Invoke(op, params)',
      '}',
      '',
    );
    for (const op of ir.operations) {
      const goParamsType = ctx.renderType(op.paramsType);
      const goResultType = ctx.renderType(op.resultType);
      if (op.summary) lines.push(`// ${op.summary}`);
      lines.push(`func (c *${p}Client) ${op.pascalName}(params map[string]interface{}) (*WireResponse, error) {`);
      lines.push(`\treturn c.Invoke(${goLit(op.name)}, params)`);
      lines.push('}', '');

      if (op.summary) lines.push(`// ${op.pascalName}Typed invokes ${op.name} with compile-time typed params and schema-validated result.`);
      lines.push(`func (c *${p}Client) ${op.pascalName}Typed(params ${goParamsType}) (${goResultType}, error) {`);
      lines.push(`\tvar zero ${goResultType}`);
      lines.push('\trawBytes, err := json.Marshal(params)');
      lines.push('\tif err != nil {');
      lines.push(`\t\treturn zero, &SpiProviderError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("marshal params for %s: %v", ${goLit(op.name)}, err)}`);
      lines.push('\t}');
      lines.push('\trawMap := map[string]interface{}{}');
      lines.push('\tif len(rawBytes) > 0 && string(rawBytes) != "null" {');
      lines.push('\t\tif err := json.Unmarshal(rawBytes, &rawMap); err != nil {');
      lines.push(`\t\t\treturn zero, &SpiProviderError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("params for %s must serialize to an object: %v", ${goLit(op.name)}, err)}`);
      lines.push('\t\t}');
      lines.push('\t}');
      lines.push(`\tresp, err := c.${op.pascalName}(rawMap)`);
      lines.push('\tif err != nil {');
      lines.push('\t\treturn zero, err');
      lines.push('\t}');
      lines.push('\tif resp == nil {');
      lines.push('\t\treturn zero, &SpiProviderError{Code: "INTERNAL", Message: "nil WireResponse"}');
      lines.push('\t}');
      lines.push('\tif !resp.OK {');
      lines.push('\t\tif resp.Error != nil {');
      lines.push('\t\t\tcode := resp.Error.Code');
      lines.push('\t\t\tif code == "" {');
      lines.push('\t\t\t\tcode = "INTERNAL"');
      lines.push('\t\t\t}');
      lines.push('\t\t\treturn zero, &SpiProviderError{Code: code, Message: resp.Error.Message, Retryable: resp.Error.Retryable}');
      lines.push('\t\t}');
      lines.push(`\t\treturn zero, &SpiProviderError{Code: "INTERNAL", Message: fmt.Sprintf("operation %q failed", ${goLit(op.name)})}`);
      lines.push('\t}');
      lines.push('\tresBytes, err := json.Marshal(resp.Result)');
      lines.push('\tif err != nil {');
      lines.push(`\t\treturn zero, &SpiProviderError{Code: "SCHEMA_MISMATCH", Message: fmt.Sprintf("marshal result for %s: %v", ${goLit(op.name)}, err)}`);
      lines.push('\t}');
      lines.push('\tvar rawResult interface{}');
      lines.push('\tif err := json.Unmarshal(resBytes, &rawResult); err != nil {');
      lines.push(`\t\treturn zero, &SpiProviderError{Code: "SCHEMA_MISMATCH", Message: fmt.Sprintf("unmarshal result for %s: %v", ${goLit(op.name)}, err)}`);
      lines.push('\t}');
      lines.push(`\tif errs := Validate${p}${op.pascalName}Result(rawResult, "result"); len(errs) > 0 {`);
      lines.push('\t\treturn zero, &SpiProviderError{Code: "SCHEMA_MISMATCH", Message: strings.Join(errs, "; ")}');
      lines.push('\t}');
      lines.push(`\tvar typedResult ${goResultType}`);
      lines.push('\tif err := json.Unmarshal(resBytes, &typedResult); err != nil {');
      lines.push(`\t\treturn zero, &SpiProviderError{Code: "SCHEMA_MISMATCH", Message: fmt.Sprintf("decode typed result for %s: %v", ${goLit(op.name)}, err)}`);
      lines.push('\t}');
      lines.push('\treturn typedResult, nil');
      lines.push('}', '');
    }
    return lines.join('\n');
  }

  emitProviderBase(ir: ContractIR, ctx: EmitterContext): string {
    const pkg = this.pkg(ctx.options);
    const p = ir.contract.pascalName;
    const header = ctx.options.headerComment ?? `// Auto-generated Go provider base for ${ir.contract.id} (v${ir.contract.version}).`;
    const lines: string[] = [
      header,
      `package ${pkg}`,
      '',
    ];
    if (ir.operations.length > 0) {
      lines.push(
        'import (',
        '\t"encoding/json"',
        '\t"errors"',
        '\t"fmt"',
        '\t"strings"',
        ')',
        '',
      );
    } else {
      lines.push(
        'import (',
        '\t"errors"',
        '\t"fmt"',
        ')',
        '',
      );
    }
    lines.push(
      `type ${p}ProviderBase struct {`,
      '\tHandlers map[string]OpHandler',
      '}',
      '',
      `func New${p}ProviderBase(handlers map[string]OpHandler) *${p}ProviderBase {`,
      '\tif handlers == nil {',
      '\t\thandlers = map[string]OpHandler{}',
      '\t}',
      `\treturn &${p}ProviderBase{Handlers: handlers}`,
      '}',
      '',
      `type ${p}TypedHandlers struct {`,
    );
    for (const op of ir.operations) {
      const goParamsType = ctx.renderType(op.paramsType);
      const goResultType = ctx.renderType(op.resultType);
      lines.push(`\t${op.pascalName} func(params ${goParamsType}) (${goResultType}, error)`);
    }
    lines.push(
      '}',
      '',
      `func NewTyped${p}ProviderBase(typed ${p}TypedHandlers) *${p}ProviderBase {`,
      '\thandlers := map[string]OpHandler{}',
    );
    for (const op of ir.operations) {
      const goParamsType = ctx.renderType(op.paramsType);
      lines.push(`\tif typed.${op.pascalName} != nil {`);
      lines.push(`\t\tfn := typed.${op.pascalName}`);
      lines.push(`\t\thandlers[${goLit(op.name)}] = func(params map[string]interface{}) (interface{}, error) {`);
      lines.push('\t\t\tif params == nil {');
      lines.push('\t\t\t\tparams = map[string]interface{}{}');
      lines.push('\t\t\t}');
      lines.push(`\t\t\tif errs := Validate${p}${op.pascalName}Params(params, "params"); len(errs) > 0 {`);
      lines.push('\t\t\t\treturn nil, &SpiProviderError{Code: "INVALID_PARAMS", Message: strings.Join(errs, "; ")}');
      lines.push('\t\t\t}');
      lines.push('\t\t\trawBytes, err := json.Marshal(params)');
      lines.push('\t\t\tif err != nil {');
      lines.push(`\t\t\t\treturn nil, &SpiProviderError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("marshal params for %s: %v", ${goLit(op.name)}, err)}`);
      lines.push('\t\t\t}');
      lines.push(`\t\t\tvar typedParams ${goParamsType}`);
      lines.push('\t\t\tif err := json.Unmarshal(rawBytes, &typedParams); err != nil {');
      lines.push(`\t\t\t\treturn nil, &SpiProviderError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("decode params for %s: %v", ${goLit(op.name)}, err)}`);
      lines.push('\t\t\t}');
      lines.push('\t\t\tres, err := fn(typedParams)');
      lines.push('\t\t\tif err != nil {');
      lines.push('\t\t\t\tvar spiErr *SpiProviderError');
      lines.push('\t\t\t\tif errors.As(err, &spiErr) {');
      lines.push('\t\t\t\t\treturn nil, spiErr');
      lines.push('\t\t\t\t}');
      lines.push('\t\t\t\treturn nil, &SpiProviderError{Code: "INTERNAL", Message: err.Error()}');
      lines.push('\t\t\t}');
      lines.push('\t\t\treturn res, nil');
      lines.push('\t\t}');
      lines.push('\t}');
    }
    lines.push(
      `\treturn New${p}ProviderBase(handlers)`,
      '}',
      '',
      `func (b *${p}ProviderBase) Handle(op string, params map[string]interface{}) (interface{}, error) {`,
      '\tfn, ok := b.Handlers[op]',
      '\tif !ok {',
      '\t\treturn nil, &SpiProviderError{Code: "UNSUPPORTED_OP", Message: fmt.Sprintf("Unsupported operation %q", op)}',
      '\t}',
      '\tif params == nil {',
      '\t\tparams = map[string]interface{}{}',
      '\t}',
      '\treturn fn(params)',
      '}',
      '',
      `func (b *${p}ProviderBase) RunStdio(providerID string) {`,
      '\tRunExecProvider(providerID, b.Handlers)',
      '}',
      '',
      `type direct${p}ProviderInvoker struct {`,
      `\tprovider *${p}ProviderBase`,
      '}',
      '',
      `func (d *direct${p}ProviderInvoker) Invoke(op string, params map[string]interface{}) (*WireResponse, error) {`,
      '\tres, err := d.provider.Handle(op, params)',
      '\tif err != nil {',
      '\t\tvar spiErr *SpiProviderError',
      '\t\tif errors.As(err, &spiErr) {',
      '\t\t\treturn &WireResponse{SPI: SpiVersion, ID: "direct", OK: false, Provider: "direct", Error: spiErr}, nil',
      '\t\t}',
      '\t\treturn &WireResponse{SPI: SpiVersion, ID: "direct", OK: false, Provider: "direct", Error: &SpiProviderError{Code: "INTERNAL", Message: err.Error()}}, nil',
      '\t}',
      '\treturn &WireResponse{SPI: SpiVersion, ID: "direct", OK: true, Provider: "direct", Result: res}, nil',
      '}',
      '',
      `func (b *${p}ProviderBase) AsInvoker() ${p}TransportInvoker {`,
      `\treturn &direct${p}ProviderInvoker{provider: b}`,
      '}',
      '',
    );
    return lines.join('\n');
  }

  emitMockDouble(ir: ContractIR, ctx: EmitterContext): string {
    const pkg = this.pkg(ctx.options);
    const p = ir.contract.pascalName;
    const header = ctx.options.headerComment ?? `// Auto-generated Go mock provider seeded from TCK fixtures for ${ir.contract.id}.`;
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
      `package ${pkg}`,
      '',
      'import (',
      '\t"encoding/json"',
      '\t"fmt"',
      ')',
      '',
      `type ${p}MockFixture struct {`,
      '\tID           string                 `json:"id"`',
      '\tOp           string                 `json:"op"`',
      '\tParams       map[string]interface{} `json:"params"`',
      '\tExpectOK     bool                   `json:"expectOk"`',
      '\tResult       interface{}            `json:"result"`',
      '\tErrorCode    string                 `json:"errorCode"`',
      '\tErrorMessage string                 `json:"errorMessage"`',
      '}',
      '',
      `const ${p}FixturesJSON = ${goLit(JSON.stringify(fixtures))}`,
      '',
      `type Mock${p}Provider struct {`,
      `\tfixtures  []${p}MockFixture`,
      '\toverrides map[string]OpHandler',
      '}',
      '',
      `func NewMock${p}Provider() *Mock${p}Provider {`,
      `\tvar fixtures []${p}MockFixture`,
      `\t_ = json.Unmarshal([]byte(${p}FixturesJSON), &fixtures)`,
      `\treturn &Mock${p}Provider{fixtures: fixtures, overrides: map[string]OpHandler{}}`,
      '}',
      '',
      `func (m *Mock${p}Provider) WithHandler(op string, handler OpHandler) *Mock${p}Provider {`,
      '\tm.overrides[op] = handler',
      '\treturn m',
      '}',
      '',
      `func (m *Mock${p}Provider) Fixtures() []${p}MockFixture {`,
      '\treturn m.fixtures',
      '}',
      '',
      `func (m *Mock${p}Provider) Handle(op string, params map[string]interface{}) (interface{}, error) {`,
      '\tif params == nil {',
      '\t\tparams = map[string]interface{}{}',
      '\t}',
      '\tif fn, ok := m.overrides[op]; ok {',
      '\t\treturn fn(params)',
      '\t}',
      '\tpBytes, _ := json.Marshal(params)',
      `\tvar fallback *${p}MockFixture`,
      '\tfor i := range m.fixtures {',
      '\t\tfix := &m.fixtures[i]',
      '\t\tif fix.Op != op {',
      '\t\t\tcontinue',
      '\t\t}',
      '\t\tif fallback == nil {',
      '\t\t\tfallback = fix',
      '\t\t}',
      '\t\tfBytes, _ := json.Marshal(fix.Params)',
      '\t\tif string(fBytes) == string(pBytes) {',
      '\t\t\tfallback = fix',
      '\t\t\tbreak',
      '\t\t}',
      '\t}',
      '\tif fallback != nil {',
      '\t\tif !fallback.ExpectOK {',
      '\t\t\tcode := fallback.ErrorCode',
      '\t\t\tif code == "" {',
      '\t\t\t\tcode = "INTERNAL"',
      '\t\t\t}',
      '\t\t\treturn nil, &SpiProviderError{Code: code, Message: fallback.ErrorMessage}',
      '\t\t}',
      '\t\treturn fallback.Result, nil',
      '\t}',
      '\treturn nil, &SpiProviderError{Code: "UNSUPPORTED_OP", Message: fmt.Sprintf("No mock fixture or handler for op %q", op)}',
      '}',
      '',
      `func (m *Mock${p}Provider) Handlers() map[string]OpHandler {`,
      '\tout := map[string]OpHandler{}',
      '\tfor _, f := range m.fixtures {',
      '\t\top := f.Op',
      '\t\tout[op] = func(params map[string]interface{}) (interface{}, error) {',
      '\t\t\treturn m.Handle(op, params)',
      '\t\t}',
      '\t}',
      '\tfor op := range m.overrides {',
      '\t\to := op',
      '\t\tout[o] = func(params map[string]interface{}) (interface{}, error) {',
      '\t\t\treturn m.Handle(o, params)',
      '\t\t}',
      '\t}',
      '\treturn out',
      '}',
      '',
    ];
    void ctx;
    return lines.join('\n');
  }

  emitTckSuite(ir: ContractIR, ctx: EmitterContext): string {
    const pkg = this.pkg(ctx.options);
    const p = ir.contract.pascalName;
    const header = ctx.options.headerComment ?? `// Auto-generated go test TCK suite for ${ir.contract.id} (v${ir.contract.version}).`;
    const lines: string[] = [
      header,
      `package ${pkg}`,
      '',
      'import (',
      '\t"errors"',
      '\t"testing"',
      ')',
      '',
      'type directGoInvoker struct {',
      `\tmock *Mock${p}Provider`,
      '}',
      '',
      'func (d *directGoInvoker) Invoke(op string, params map[string]interface{}) (*WireResponse, error) {',
      '\tres, err := d.mock.Handle(op, params)',
      '\tif err != nil {',
      '\t\treturn &WireResponse{SPI: SpiVersion, ID: "tck", OK: false, Provider: "mock"}, err',
      '\t}',
      '\treturn &WireResponse{SPI: SpiVersion, ID: "tck", OK: true, Provider: "mock", Result: res}, nil',
      '}',
      '',
      `func Test${p}MockAndValidators(t *testing.T) {`,
      `\tmock := NewMock${p}Provider()`,
      `\tclient := New${p}Client(&directGoInvoker{mock: mock})`,
      '\tvalidators := map[string]func(interface{}, string) []string{',
      ...ir.operations.map((op) => `\t\t${goLit(op.name)}: Validate${p}${op.pascalName}Result,`),
      '\t}',
      '\tfor _, fix := range mock.Fixtures() {',
      '\t\tif !fix.ExpectOK {',
      '\t\t\tcontinue',
      '\t\t}',
      '\t\tresp, err := client.Invoke(fix.Op, fix.Params)',
      '\t\tif err != nil || !resp.OK {',
      '\t\t\tt.Fatalf("fixture %s (%s) failed: err=%v resp=%+v", fix.ID, fix.Op, err, resp)',
      '\t\t}',
      '\t\tif vFn, ok := validators[fix.Op]; ok {',
      '\t\t\tif errs := vFn(resp.Result, fix.Op); len(errs) > 0 {',
      '\t\t\t\tt.Fatalf("schema errors for %s: %v", fix.Op, errs)',
      '\t\t\t}',
      '\t\t}',
      '\t}',
      '}',
      '',
      `func Test${p}UnknownOpUnsupported(t *testing.T) {`,
      `\tmock := NewMock${p}Provider()`,
      '\t_, err := mock.Handle("__tck_nonexistent_op__", map[string]interface{}{})',
      '\tif err == nil {',
      '\t\tt.Fatal("expected error for unknown op")',
      '\t}',
      '\tvar spiErr *SpiProviderError',
      '\tif !errors.As(err, &spiErr) || spiErr.Code != "UNSUPPORTED_OP" {',
      '\t\tt.Fatalf("expected UNSUPPORTED_OP, got %v", err)',
      '\t}',
      '}',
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
      packageName: this.pkg(ctx.options),
    };
    return {
      path: 'manifest.json',
      content: `${JSON.stringify(doc, null, 2)}\n`,
      kind: 'manifest',
    };
  }

  emitBundle(ir: ContractIR, options: CodegenOptions = {}): GeneratedArtifactBundle {
    const pkg = this.pkg(options);
    const ctx: EmitterContext = { ir, options, renderType: renderGoType };
    const modulePath = goModulePath(ir.contract.slug);
    const goMod = `module ${modulePath}\n\ngo 1.22\n`;
    const files: GeneratedFile[] = [
      { path: 'go.mod', content: goMod, kind: 'manifest' },
      { path: 'spi_kernel.go', content: renderGoKernel(pkg), kind: 'kernel' },
      { path: 'models.go', content: this.emitModelsFile(ir, ctx), kind: 'models' },
      { path: 'validators.go', content: this.emitValidatorsFile(ir, ctx), kind: 'validators' },
      { path: 'client.go', content: this.emitConsumerPort(ir, ctx), kind: 'client' },
      { path: 'provider.go', content: this.emitProviderBase(ir, ctx), kind: 'provider' },
    ];
    if (options.emitMocks !== false) {
      files.push({ path: 'mock.go', content: this.emitMockDouble(ir, ctx), kind: 'mock' });
    }
    if (options.emitTests !== false) {
      files.push({ path: 'contract_test.go', content: this.emitTckSuite(ir, ctx), kind: 'tck' });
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
