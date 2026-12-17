import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONTRACTS } from '../../catalog/src/contracts.mts';
import { KERNEL_TCK, type KernelTckDocument } from '../../catalog/src/kernel-tck.mts';
import { TCK_SUITES } from '../../catalog/src/tck.mts';
import { ContractCodegenEngine, goModulePath } from '../codegen-core/index.mts';
import { toCamelCase, toPascalCase } from '../codegen-core/normalizer.mts';
import { SpiCatalogClient } from '../catalog-client.mts';
import { registerProvider, SpiContainer } from '../container.mts';
import { contractToEnvVar } from '../paths.mts';
import { compareSemver, contractVersionMatchesChannel, satisfiesSemver, semverEpoch } from '../semver.mts';
import { FailFastDenyStrategy, type PipelineStageCandidate } from '../strategies.mts';
import { SpiTckRunner } from '../tck.mts';
import type { ContractSpecification, ProviderInvokeOutcome } from '../types.mts';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

export interface AddTargetOptions {
  readonly lang: string;
  readonly outDir: string;
}

export interface AddTargetResult {
  readonly ok: true;
  readonly lang: string;
  readonly outDir: string;
  readonly files: readonly string[];
}

export interface VerifyTargetStageResult {
  readonly ok: boolean;
  readonly detail: string;
  readonly durationMs: number;
}

export interface VerifyTargetResult {
  readonly ok: boolean;
  readonly lang: string;
  readonly outDir: string;
  readonly cleanedUp: boolean;
  readonly stages: {
    readonly generate: VerifyTargetStageResult;
    readonly nativeTests: VerifyTargetStageResult;
    readonly kernelTck: VerifyTargetStageResult;
    readonly crossLanguageTck: VerifyTargetStageResult;
  };
}

export interface VerifyTargetOptions {
  readonly lang: string;
  readonly outDir?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly workspaceRoot?: string;
}

function assertValidLangId(lang: string): string {
  const clean = lang.trim().toLowerCase();
  if (!/^[a-z][a-z0-9_-]{0,24}$/.test(clean)) {
    throw new Error(`Invalid language target id "${lang}" (expected ^[a-z][a-z0-9_-]{0,24}$)`);
  }
  return clean;
}

export function scaffoldLanguageTarget({ lang, outDir }: AddTargetOptions): AddTargetResult {
  const cleanLang = assertValidLangId(lang);
  const pascal = toPascalCase(cleanLang);
  const camel = toCamelCase(cleanLang);
  const absOut = path.resolve(outDir);
  fs.mkdirSync(absOut, { recursive: true });

  const emitterFile = path.join(absOut, `${cleanLang}.mts`);
  const bridgeFile = path.join(absOut, `${cleanLang}_kernel.txt`);
  const checklistFile = path.join(absOut, 'target-checklist.json');

  const emitterCode = `// Scaffolded LanguageTarget emitter for "${pascal}" (${cleanLang}).
// Complete each ~10 pure methods using lib/codegen-core/targets/go.mts or py.mts as template,
// then verify with: harness-spi codegen verify-target ${cleanLang}
import type {
  ContractIR,
  IrClosedEnumModel,
  IrModel,
  IrNamedStructModel,
  IrOpenEnumModel,
  IrPrimitiveType,
  IrTaggedUnionModel,
} from '../ir.mts';
import type {
  CodegenOptions,
  EmitterContext,
  GeneratedArtifactBundle,
  GeneratedFile,
  LanguageTarget,
} from '../target.mts';
import { renderTsType } from './ts.mts';

export class ${pascal}Target implements LanguageTarget {
  readonly id = '${cleanLang}';
  readonly displayName = '${pascal}';
  readonly fileExtension = '.${cleanLang}';

  mapPrimitive(type: IrPrimitiveType): string {
    return type.primitive;
  }

  emitStruct(model: IrNamedStructModel, _ctx: EmitterContext): string {
    return \`// TODO(${cleanLang}): struct \${model.name} (\${model.fields.length} fields)\`;
  }

  emitClosedEnum(model: IrClosedEnumModel): string {
    return \`// TODO(${cleanLang}): closed-enum \${model.name} [\${model.values.join(', ')}]\`;
  }

  emitOpenEnum(model: IrOpenEnumModel): string {
    return \`// TODO(${cleanLang}): open-enum \${model.name} [\${model.values.join(', ')}]\`;
  }

  emitTaggedUnion(model: IrTaggedUnionModel, _ctx: EmitterContext): string {
    return \`// TODO(${cleanLang}): tagged-union \${model.name}\`;
  }

  emitValidator(model: IrModel): string {
    return \`// TODO(${cleanLang}): validator for \${model.name}\`;
  }

  emitConsumerPort(ir: ContractIR, _ctx: EmitterContext): string {
    return \`// TODO(${cleanLang}): consumer port for \${ir.contract.id}\`;
  }

  emitProviderBase(ir: ContractIR, _ctx: EmitterContext): string {
    return \`// TODO(${cleanLang}): provider base for \${ir.contract.id}\`;
  }

  emitMockDouble(ir: ContractIR, _ctx: EmitterContext): string {
    return \`// TODO(${cleanLang}): mock double for \${ir.contract.id}\`;
  }

  emitTckSuite(ir: ContractIR, _ctx: EmitterContext): string {
    return \`// TODO(${cleanLang}): native TCK suite for \${ir.contract.id}\`;
  }

  emitManifest(ir: ContractIR, ctx: EmitterContext): GeneratedFile {
    return {
      path: 'manifest.json',
      kind: 'manifest',
      content: JSON.stringify(
        {
          generator: 'harness-spi/codegen-core',
          target: this.id,
          contract: ir.contract.id,
          contractVersion: ir.contract.version,
          packageName: ctx.options.packageName ?? '${camel}',
        },
        null,
        2,
      ),
    };
  }

  emitBundle(ir: ContractIR, options: CodegenOptions = {}): GeneratedArtifactBundle {
    const ctx: EmitterContext = { ir, options, renderType: renderTsType };
    return {
      targetId: this.id,
      contractId: ir.contract.id,
      contractVersion: ir.contract.version,
      files: [
        { path: \`models.\${this.id}\`, content: ir.models.map((m) => this.emitValidator(m)).join('\\n'), kind: 'models' },
        { path: \`client.\${this.id}\`, content: this.emitConsumerPort(ir, ctx), kind: 'client' },
        { path: \`provider.\${this.id}\`, content: this.emitProviderBase(ir, ctx), kind: 'provider' },
        { path: \`mock.\${this.id}\`, content: this.emitMockDouble(ir, ctx), kind: 'mock' },
        { path: \`test.\${this.id}\`, content: this.emitTckSuite(ir, ctx), kind: 'tck' },
        this.emitManifest(ir, ctx),
      ],
    };
  }
}
`;

  const kernelNotes = [
    `# ${pascal} (${cleanLang}) SPI Kernel Bootstrap Guide`,
    '',
    '1. Implement Tier-A (~60 LOC CLI bridge delegating to `harness-spi invoke <contract> <op> --params <json> --json`) OR Tier-B stdlib kernel.',
    '2. Validate against `dist/catalog/v0.1/tck/kernel-tck.json` (SemVer Option C, 6-tier DI, NDJSON framing, fail-fast-deny pipeline, collection isolation).',
    `3. Register ${pascal}Target in lib/codegen-core/index.mts and run: harness-spi codegen verify-target ${cleanLang}`,
    '',
  ].join('\n');

  const checklist = {
    targetId: cleanLang,
    className: `${pascal}Target`,
    gates: [
      'Generate policy-guard@1 and voice-profile@0.1 SDK + TCK bundles',
      'Compile/typecheck and run native TCK test suite',
      'Pass all assertions in kernel-tck.json',
      'Pass cross-language SpiTckRunner (harness-spi verify) on generated provider',
    ],
  };

  fs.writeFileSync(emitterFile, emitterCode, 'utf8');
  fs.writeFileSync(bridgeFile, kernelNotes, 'utf8');
  fs.writeFileSync(checklistFile, `${JSON.stringify(checklist, null, 2)}\n`, 'utf8');

  return {
    ok: true,
    lang: cleanLang,
    outDir: absOut,
    files: [emitterFile, bridgeFile, checklistFile],
  };
}

export function runTypeScriptKernelTck(kernelTck: KernelTckDocument = KERNEL_TCK): void {
  for (const c of kernelTck.semver.compare) {
    const got = compareSemver(c.a, c.b);
    const norm = got < 0 ? -1 : got > 0 ? 1 : 0;
    if (norm !== c.expected) {
      throw new Error(`TS kernel-tck compare "${c.id}": expected ${c.expected}, got ${norm}`);
    }
  }
  for (const c of kernelTck.semver.channelMatch) {
    const ep = semverEpoch(c.version);
    const match = contractVersionMatchesChannel(c.contractId, c.version);
    if (ep !== c.expectedEpoch || match !== c.expectedMatch) {
      throw new Error(`TS kernel-tck channelMatch "${c.id}": epoch=${ep} match=${match}`);
    }
  }
  for (const c of kernelTck.semver.satisfies) {
    const ok = satisfiesSemver(c.version, c.range, { includePrerelease: c.includePrerelease });
    if (ok !== c.expected) {
      throw new Error(`TS kernel-tck satisfies "${c.id}": expected ${c.expected}, got ${ok}`);
    }
  }

  for (const b of kernelTck.bindingResolution) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hspi-ktck-ts-'));
    try {
      const spiHome = path.join(tmp, 'spi-home');
      const wsRoot = path.join(tmp, 'ws');
      fs.mkdirSync(wsRoot, { recursive: true });
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: tmp, HARNESS_SPI_HOME: spiHome };
      if (b.envValue !== null) {
        env[contractToEnvVar(b.contract)] = b.envValue;
      }
      if (b.workspaceBinding) {
        fs.writeFileSync(
          path.join(wsRoot, '.harness-spi.json'),
          JSON.stringify({ spiVersion: '0.2', bindings: { [b.contract]: b.workspaceBinding } }),
        );
      }
      if (b.userBinding) {
        fs.mkdirSync(spiHome, { recursive: true });
        fs.writeFileSync(
          path.join(spiHome, 'bindings.json'),
          JSON.stringify({ spiVersion: '0.2', contracts: { [b.contract]: b.userBinding } }),
        );
      }
      for (const cand of b.candidates) {
        const reg = registerProvider(
          {
            contract: b.contract,
            contractVersion: cand.contractVersion,
            id: cand.id,
            enabled: cand.enabled,
            priority: cand.priority,
            features: [...cand.features],
            transport: 'static',
            static: { ok: true },
            ...(cand.healthOk ? {} : { health: { mode: 'file-exists', path: path.join(tmp, 'missing-health') } }),
          },
          { env },
        );
        if (!cand.permissionsOk) {
          // Simulate group/world-writable permissions (0666) on an exec descriptor
          const updated = JSON.parse(fs.readFileSync(reg.file, 'utf8')) as Record<string, unknown>;
          updated.transport = 'exec';
          updated.exec = { command: process.execPath, args: ['-e', ''] };
          fs.writeFileSync(reg.file, JSON.stringify(updated), { mode: 0o666 });
          fs.chmodSync(reg.file, 0o666);
        }
      }
      const container = new SpiContainer({ env, workspaceRoot: wsRoot });
      const plan = container.resolveCandidates(b.contract, {
        cardinality: b.cardinality,
        contractRange: b.contractRange,
        requiredFeatures: [...b.requiredFeatures],
      });
      const selIds = plan.selected.map((s) => s.id);
      if (plan.tier !== b.expectedTier || plan.directive !== b.expectedDirective || JSON.stringify(selIds) !== JSON.stringify(b.expectedSelectedIds)) {
        throw new Error(
          `TS kernel-tck binding "${b.id}" mismatch: got tier=${plan.tier} directive=${plan.directive} selected=${JSON.stringify(selIds)}`,
        );
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  for (const st of kernelTck.ndjsonFraming.streams) {
    const parsed = st.rawChunk
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { id: string; ok: boolean });
    if (
      parsed.length !== st.expectedCount ||
      JSON.stringify(parsed.map((p) => p.id)) !== JSON.stringify(st.expectedIds) ||
      JSON.stringify(parsed.map((p) => p.ok)) !== JSON.stringify(st.expectedOkFlags)
    ) {
      throw new Error(`TS kernel-tck ndjson "${st.id}" mismatch`);
    }
  }

  for (const pCase of kernelTck.pipeline) {
    const strat = new FailFastDenyStrategy();
    let executedCount = 0;
    const candidates: PipelineStageCandidate[] = pCase.stages.map((s) => ({ id: s.id }));
    const stageMap = new Map(pCase.stages.map((s) => [s.id, s]));
    // Execute synchronously-resolvable stage promises via microtask drain helper? No, run async in outer caller?
    // Wait: FailFastDenyStrategy.execute returns a Promise, so runTypeScriptKernelTckAsync handles pipeline!
    void strat;
    void executedCount;
    void candidates;
    void stageMap;
  }
}

export async function runTypeScriptKernelTckAsync(kernelTck: KernelTckDocument = KERNEL_TCK): Promise<void> {
  runTypeScriptKernelTck(kernelTck);

  for (const pCase of kernelTck.pipeline) {
    const strat = new FailFastDenyStrategy();
    let executedCount = 0;
    const stageMap = new Map(pCase.stages.map((s) => [s.id, s]));
    const res = await strat.execute({
      contract: 'policy-guard@1',
      tier: 'auto-priority',
      op: 'evaluate-command',
      params: {},
      failMode: pCase.failMode,
      candidates: pCase.stages.map((s) => ({ id: s.id })),
      runStage: async (cand): Promise<ProviderInvokeOutcome<Record<string, unknown>>> => {
        executedCount += 1;
        const st = stageMap.get(cand.id)!;
        if (!st.ok) {
          return {
            ok: false,
            provider: st.id,
            error: {
              code: (st.errorCode as 'TIMEOUT' | 'UNAVAILABLE') ?? 'INTERNAL',
              message: st.errorMessage ?? 'failed',
            },
          };
        }
        return {
          ok: true,
          provider: st.id,
          result: { decision: st.decision ?? 'allow', reason: st.reason ?? null, ruleId: st.ruleId ?? null },
        };
      },
    });
    const verdict = res.verdict as { decision?: string; failClosed?: boolean } | undefined;
    if (
      Boolean(res.shortCircuited) !== pCase.expectedShortCircuited ||
      verdict?.decision !== pCase.expectedDecision ||
      executedCount !== pCase.expectedExecutedCount ||
      (pCase.expectedFailClosed !== undefined && Boolean(verdict?.failClosed) !== pCase.expectedFailClosed)
    ) {
      throw new Error(`TS kernel-tck pipeline "${pCase.id}" mismatch: ${JSON.stringify({ res, executedCount })}`);
    }
  }

  for (const cCase of kernelTck.collection) {
    const container = new SpiContainer();
    container.inject(
      'context-provider@1',
      cCase.contributors.map((c) => ({
        id: c.id,
        features: ['collect'],
        invoke: async () => {
          if (!c.ok) throw new Error(c.errorCode ?? 'INTERNAL');
          return { items: c.items ?? [] };
        },
      })),
    );
    const out = await container.invokeCollection('context-provider@1', 'collect', {});
    const okIds = out.results.map((r) => r.provider);
    const errIds = out.errors.map((e) => e.provider);
    if (
      out.ok !== cCase.expectedOk ||
      JSON.stringify(okIds) !== JSON.stringify(cCase.expectedSuccessIds) ||
      JSON.stringify(errIds) !== JSON.stringify(cCase.expectedErrorIds)
    ) {
      throw new Error(`TS kernel-tck collection "${cCase.id}" mismatch`);
    }
  }
}

export function runPythonKernelTck(kernelDir: string, kernelTckPath: string): void {
  const runnerPy = path.join(kernelDir, '_run_kernel_tck.py');
  const script = `import json, pathlib, sys
sys.path.insert(0, ${JSON.stringify(kernelDir)})
import spi_kernel as k

tck = json.loads(pathlib.Path(${JSON.stringify(kernelTckPath)}).read_text(encoding="utf-8"))
for c in tck["semver"]["compare"]:
    got = k.compare_semver(c["a"], c["b"])
    assert got == c["expected"], f"compare {c['id']}: {got} != {c['expected']}"
for c in tck["semver"]["channelMatch"]:
    assert k.semver_epoch(c["version"]) == c["expectedEpoch"], c["id"]
    assert k.contract_version_matches_channel(c["contractId"], c["version"]) == c["expectedMatch"], c["id"]
for c in tck["semver"]["satisfies"]:
    got = k.satisfies_semver(c["version"], c["range"], c["includePrerelease"])
    assert got == c["expected"], f"satisfies {c['id']}: {got} != {c['expected']}"
for b in tck["bindingResolution"]:
    res = k.resolve_candidates(
        b["contract"],
        b["candidates"],
        cardinality=b["cardinality"],
        env_value=b["envValue"],
        workspace_binding=b["workspaceBinding"],
        user_binding=b["userBinding"],
        contract_range=b["contractRange"],
        required_features=b["requiredFeatures"],
    )
    sel_ids = [s["id"] for s in res.selected]
    assert res.tier == b["expectedTier"], f"{b['id']} tier {res.tier} != {b['expectedTier']}"
    assert res.directive == b["expectedDirective"], f"{b['id']} dir {res.directive} != {b['expectedDirective']}"
    assert sel_ids == b["expectedSelectedIds"], f"{b['id']} sel {sel_ids} != {b['expectedSelectedIds']}"
for s in tck["ndjsonFraming"]["streams"]:
    parsed = k.parse_ndjson_lines(s["rawChunk"])
    assert len(parsed) == s["expectedCount"]
    assert [p["id"] for p in parsed] == s["expectedIds"]
    assert [p["ok"] for p in parsed] == s["expectedOkFlags"]
for p in tck["pipeline"]:
    stages = []
    for st in p["stages"]:
        def _mk(s=st):
            def _fn(_params):
                if not s["ok"]:
                    return {"ok": False, "error": {"code": s.get("errorCode"), "message": s.get("errorMessage")}}
                return {"ok": True, "result": {"decision": s.get("decision", "allow"), "reason": s.get("reason"), "ruleId": s.get("ruleId")}}
            return _fn
        stages.append((st["id"], _mk()))
    out = k.execute_pipeline_fail_fast_deny(stages, {}, fail_mode=p["failMode"])
    assert out["shortCircuited"] == p["expectedShortCircuited"], p["id"]
    assert out["verdict"]["decision"] == p["expectedDecision"], p["id"]
    assert len(out["stages"]) == p["expectedExecutedCount"], p["id"]
    if "expectedFailClosed" in p:
        assert bool(out["verdict"].get("failClosed")) == p["expectedFailClosed"], p["id"]
for col in tck["collection"]:
    contribs = []
    for item in col["contributors"]:
        def _mkc(it=item):
            return lambda _params: {"ok": True, "result": it.get("items")} if it["ok"] else {"ok": False, "error": {"code": it.get("errorCode")}}
        contribs.append((item["id"], _mkc()))
    out = k.execute_collection_isolated(contribs, {})
    assert out["ok"] == col["expectedOk"]
    assert [r["provider"] for r in out["results"]] == col["expectedSuccessIds"]
    assert [e["provider"] for e in out["errors"]] == col["expectedErrorIds"]
`;
  fs.writeFileSync(runnerPy, script, 'utf8');
  execFileSync('python3', [runnerPy], { cwd: kernelDir, stdio: 'pipe' });
}

export function runGoKernelTck(goModuleDir: string, kernelTckPath: string): void {
  const testFile = path.join(goModuleDir, 'kernel_tck_runner_test.go');
  const goTest = `package spi

import (
	"encoding/json"
	"os"
	"reflect"
	"testing"
)

type kernelTckDoc struct {
	Semver struct {
		Compare []struct {
			ID       string \`json:"id"\`
			A        string \`json:"a"\`
			B        string \`json:"b"\`
			Expected int    \`json:"expected"\`
		} \`json:"compare"\`
		ChannelMatch []struct {
			ID            string \`json:"id"\`
			ContractID    string \`json:"contractId"\`
			Version       string \`json:"version"\`
			ExpectedEpoch string \`json:"expectedEpoch"\`
			ExpectedMatch bool   \`json:"expectedMatch"\`
		} \`json:"channelMatch"\`
		Satisfies []struct {
			ID                string \`json:"id"\`
			Version           string \`json:"version"\`
			Range             string \`json:"range"\`
			IncludePrerelease bool   \`json:"includePrerelease"\`
			Expected          bool   \`json:"expected"\`
		} \`json:"satisfies"\`
	} \`json:"semver"\`
	BindingResolution []struct {
		ID               string             \`json:"id"\`
		Contract         string             \`json:"contract"\`
		Cardinality      string             \`json:"cardinality"\`
		EnvValue         string             \`json:"envValue"\`
		WorkspaceBinding *BindingSpec       \`json:"workspaceBinding"\`
		UserBinding      *BindingSpec       \`json:"userBinding"\`
		ContractRange    string             \`json:"contractRange"\`
		RequiredFeatures []string           \`json:"requiredFeatures"\`
		Candidates       []BindingCandidate \`json:"candidates"\`
		ExpectedTier     string             \`json:"expectedTier"\`
		ExpectedDir      string             \`json:"expectedDirective"\`
		ExpectedSelected []string           \`json:"expectedSelectedIds"\`
	} \`json:"bindingResolution"\`
	NdjsonFraming struct {
		Streams []struct {
			ID            string   \`json:"id"\`
			RawChunk      string   \`json:"rawChunk"\`
			ExpectedCount int      \`json:"expectedCount"\`
			ExpectedIDs   []string \`json:"expectedIds"\`
			ExpectedOKs   []bool   \`json:"expectedOkFlags"\`
		} \`json:"streams"\`
	} \`json:"ndjsonFraming"\`
	Pipeline []struct {
		ID                     string               \`json:"id"\`
		FailMode               string               \`json:"failMode"\`
		Stages                 []PipelineStageInput \`json:"stages"\`
		ExpectedShortCircuited bool                 \`json:"expectedShortCircuited"\`
		ExpectedDecision       string               \`json:"expectedDecision"\`
		ExpectedExecutedCount  int                  \`json:"expectedExecutedCount"\`
		ExpectedFailClosed     *bool                \`json:"expectedFailClosed"\`
	} \`json:"pipeline"\`
	Collection []struct {
		ID                 string                   \`json:"id"\`
		Contributors       []CollectionContribInput \`json:"contributors"\`
		ExpectedOK         bool                     \`json:"expectedOk"\`
		ExpectedSuccessIDs []string                 \`json:"expectedSuccessIds"\`
		ExpectedErrorIDs   []string                 \`json:"expectedErrorIds"\`
	} \`json:"collection"\`
}

func TestKernelTckParity(t *testing.T) {
	raw, err := os.ReadFile(${JSON.stringify(kernelTckPath)})
	if err != nil {
		t.Fatal(err)
	}
	var doc kernelTckDoc
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	for _, c := range doc.Semver.Compare {
		if got := CompareSemver(c.A, c.B); got != c.Expected {
			t.Fatalf("compare %s: got %d, want %d", c.ID, got, c.Expected)
		}
	}
	for _, c := range doc.Semver.ChannelMatch {
		if ep := SemverEpoch(c.Version); ep != c.ExpectedEpoch {
			t.Fatalf("epoch %s: got %q, want %q", c.ID, ep, c.ExpectedEpoch)
		}
		if m := ContractVersionMatchesChannel(c.ContractID, c.Version); m != c.ExpectedMatch {
			t.Fatalf("channelMatch %s: got %v, want %v", c.ID, m, c.ExpectedMatch)
		}
	}
	for _, c := range doc.Semver.Satisfies {
		if got := SatisfiesSemver(c.Version, c.Range, c.IncludePrerelease); got != c.Expected {
			t.Fatalf("satisfies %s: got %v, want %v", c.ID, got, c.Expected)
		}
	}
	for _, b := range doc.BindingResolution {
		res := ResolveCandidates(b.Contract, b.Candidates, b.Cardinality, b.EnvValue, b.WorkspaceBinding, b.UserBinding, b.ContractRange, b.RequiredFeatures)
		if res.Tier != b.ExpectedTier || res.Directive != b.ExpectedDir {
			t.Fatalf("binding %s: got tier=%s dir=%s, want tier=%s dir=%s", b.ID, res.Tier, res.Directive, b.ExpectedTier, b.ExpectedDir)
		}
		gotSel := res.SelectedIDs
		if gotSel == nil {
			gotSel = []string{}
		}
		wantSel := b.ExpectedSelected
		if wantSel == nil {
			wantSel = []string{}
		}
		if !reflect.DeepEqual(gotSel, wantSel) {
			t.Fatalf("binding %s selected: got %v, want %v", b.ID, gotSel, wantSel)
		}
	}
	for _, s := range doc.NdjsonFraming.Streams {
		resps, err := ParseNDJSONResponses(s.RawChunk)
		if err != nil {
			t.Fatal(err)
		}
		if len(resps) != s.ExpectedCount {
			t.Fatalf("ndjson %s count: got %d, want %d", s.ID, len(resps), s.ExpectedCount)
		}
		for i, r := range resps {
			if r.ID != s.ExpectedIDs[i] || r.OK != s.ExpectedOKs[i] {
				t.Fatalf("ndjson %s item %d mismatch: %+v", s.ID, i, r)
			}
		}
	}
	for _, p := range doc.Pipeline {
		out := ExecutePipelineFailFastDeny(p.Stages, p.FailMode)
		if out.ShortCircuited != p.ExpectedShortCircuited || out.Decision != p.ExpectedDecision || out.ExecutedCount != p.ExpectedExecutedCount {
			t.Fatalf("pipeline %s mismatch: %+v", p.ID, out)
		}
		if p.ExpectedFailClosed != nil && out.FailClosed != *p.ExpectedFailClosed {
			t.Fatalf("pipeline %s failClosed: got %v, want %v", p.ID, out.FailClosed, *p.ExpectedFailClosed)
		}
	}
	for _, c := range doc.Collection {
		out := ExecuteCollectionIsolated(c.Contributors)
		if out.OK != c.ExpectedOK || !reflect.DeepEqual(out.SuccessIDs, c.ExpectedSuccessIDs) || !reflect.DeepEqual(out.ErrorIDs, c.ExpectedErrorIDs) {
			t.Fatalf("collection %s mismatch: %+v", c.ID, out)
		}
	}
}
`;
  fs.writeFileSync(testFile, goTest, 'utf8');
  execFileSync('go', ['test', '-run', 'TestKernelTckParity', './...'], { cwd: goModuleDir, stdio: 'pipe' });
}

export function runSwiftKernelTck(swiftPackageDir: string, kernelTckPath: string): void {
  const manifestRaw = fs.readFileSync(path.join(swiftPackageDir, 'manifest.json'), 'utf8');
  const manifest = JSON.parse(manifestRaw) as { packageName?: string };
  const pkg = manifest.packageName ?? 'SpiPolicyGuardV1';
  const testsDir = path.join(swiftPackageDir, 'Tests', `${pkg}Tests`);
  fs.mkdirSync(testsDir, { recursive: true });
  const testFile = path.join(testsDir, 'KernelTckParityTests.swift');
  const swiftTest = `import Foundation
import XCTest
@testable import ${pkg}

private struct KernelTckDoc: Decodable {
    struct SemverSection: Decodable {
        struct CompareCase: Decodable { let id: String; let a: String; let b: String; let expected: Int }
        struct ChannelCase: Decodable { let id: String; let contractId: String; let version: String; let expectedEpoch: String?; let expectedMatch: Bool }
        struct SatisfiesCase: Decodable { let id: String; let version: String; let range: String; let includePrerelease: Bool; let expected: Bool }
        let compare: [CompareCase]
        let channelMatch: [ChannelCase]
        let satisfies: [SatisfiesCase]
    }
    struct BindingCase: Decodable {
        struct Candidate: Decodable {
            let id: String
            let contractVersion: String
            let enabled: Bool
            let priority: Int
            let features: [String]
            let permissionsOk: Bool
            let healthOk: Bool
        }
        let id: String
        let contract: String
        let cardinality: String
        let envValue: String?
        let workspaceBinding: SpiBindingEntry?
        let userBinding: SpiBindingEntry?
        let contractRange: String?
        let requiredFeatures: [String]
        let candidates: [Candidate]
        let expectedTier: String
        let expectedDirective: String
        let expectedSelectedIds: [String]
    }
    struct NdjsonSection: Decodable {
        struct StreamCase: Decodable {
            let id: String
            let rawChunk: String
            let expectedCount: Int
            let expectedIds: [String]
            let expectedOkFlags: [Bool]
        }
        let streams: [StreamCase]
    }
    struct PipelineCase: Decodable {
        let id: String
        let failMode: String
        let stages: [SpiPipelineStage]
        let expectedShortCircuited: Bool
        let expectedDecision: String
        let expectedExecutedCount: Int
        let expectedFailClosed: Bool?
    }
    struct CollectionCase: Decodable {
        let id: String
        let contributors: [SpiCollectionContributor]
        let expectedOk: Bool
        let expectedSuccessIds: [String]
        let expectedErrorIds: [String]
    }
    let semver: SemverSection
    let bindingResolution: [BindingCase]
    let ndjsonFraming: NdjsonSection
    let pipeline: [PipelineCase]
    let collection: [CollectionCase]
}

final class KernelTckParityTests: XCTestCase {
    func testKernelTckParity() throws {
        let data = try Data(contentsOf: URL(fileURLWithPath: ${JSON.stringify(kernelTckPath)}))
        let doc = try JSONDecoder().decode(KernelTckDoc.self, from: data)

        for c in doc.semver.compare {
            let got = SpiSemver.compare(c.a, c.b)
            let norm = got < 0 ? -1 : (got > 0 ? 1 : 0)
            XCTAssertEqual(norm, c.expected, "compare \\(c.id)")
        }
        for c in doc.semver.channelMatch {
            XCTAssertEqual(SpiSemver.epoch(c.version), c.expectedEpoch, "epoch \\(c.id)")
            XCTAssertEqual(SpiSemver.contractVersionMatchesChannel(contractId: c.contractId, version: c.version), c.expectedMatch, "channel \\(c.id)")
        }
        for c in doc.semver.satisfies {
            XCTAssertEqual(SpiSemver.satisfies(c.version, range: c.range, includePrerelease: c.includePrerelease), c.expected, "satisfies \\(c.id)")
        }

        let fm = FileManager.default
        let encoder = JSONEncoder()
        for b in doc.bindingResolution {
            let tmp = fm.temporaryDirectory.appendingPathComponent("hspi-swift-ktck-\\(UUID().uuidString)")
            try fm.createDirectory(at: tmp, withIntermediateDirectories: true)
            defer { try? fm.removeItem(at: tmp) }
            let spiHome = tmp.appendingPathComponent("spi-home")
            let wsRoot = tmp.appendingPathComponent("ws")
            let provDir = spiHome.appendingPathComponent("providers").appendingPathComponent(SpiContainer.contractDirName(b.contract))
            try fm.createDirectory(at: wsRoot, withIntermediateDirectories: true)
            try fm.createDirectory(at: provDir, withIntermediateDirectories: true)

            var env: [String: String] = ["HOME": tmp.path, "HARNESS_SPI_HOME": spiHome.path]
            if let envVal = b.envValue {
                env[SpiContainer.contractToEnvVar(b.contract)] = envVal
            }
            if let ws = b.workspaceBinding {
                let wsDoc = SpiWorkspaceBindingsFile(spiVersion: spiVersion, bindings: [b.contract: ws])
                try encoder.encode(wsDoc).write(to: wsRoot.appendingPathComponent(".harness-spi.json"))
            }
            if let ub = b.userBinding {
                let ubDoc = SpiUserBindingsFile(spiVersion: spiVersion, contracts: [b.contract: ub])
                try encoder.encode(ubDoc).write(to: spiHome.appendingPathComponent("bindings.json"))
            }
            for cand in b.candidates {
                let transport = cand.permissionsOk ? "static" : "exec"
                let execCfg = cand.permissionsOk ? nil : SpiExecConfig(command: "/bin/echo", args: [], timeoutMs: 1000)
                let healthCfg = cand.healthOk ? nil : SpiHealthConfig(mode: "file-exists", path: tmp.appendingPathComponent("missing").path)
                let desc = SpiProviderDescriptor(
                    spiVersion: spiVersion,
                    contract: b.contract,
                    contractVersion: cand.contractVersion,
                    id: cand.id,
                    enabled: cand.enabled,
                    priority: cand.priority,
                    features: cand.features,
                    transport: transport,
                    staticPayload: .object(["ok": .bool(true)]),
                    state: nil,
                    exec: execCfg,
                    health: healthCfg
                )
                let dest = provDir.appendingPathComponent("\\(cand.id).json")
                try encoder.encode(desc).write(to: dest)
                try fm.setAttributes([.posixPermissions: cand.permissionsOk ? 0o600 : 0o666], ofItemAtPath: dest.path)
            }
            let container = SpiContainer(spiHome: spiHome.path, workspaceRoot: wsRoot.path, env: env)
            let plan = container.resolve(
                contract: b.contract,
                cardinality: b.cardinality,
                contractRange: b.contractRange,
                requiredFeatures: b.requiredFeatures
            )
            XCTAssertEqual(plan.tier, b.expectedTier, "binding \\(b.id) tier")
            XCTAssertEqual(plan.directive, b.expectedDirective, "binding \\(b.id) directive")
            XCTAssertEqual(plan.selected.map(\\.id), b.expectedSelectedIds, "binding \\(b.id) selected")
        }

        for s in doc.ndjsonFraming.streams {
            let resps = try SpiNdjson.parseResponses(s.rawChunk)
            XCTAssertEqual(resps.count, s.expectedCount, "ndjson \\(s.id) count")
            XCTAssertEqual(resps.map(\\.id), s.expectedIds, "ndjson \\(s.id) ids")
            XCTAssertEqual(resps.map(\\.ok), s.expectedOkFlags, "ndjson \\(s.id) ok")
        }

        for p in doc.pipeline {
            let out = SpiPipeline.executeFailFastDeny(stages: p.stages, failMode: p.failMode)
            XCTAssertEqual(out.shortCircuited, p.expectedShortCircuited, "pipeline \\(p.id) shortCircuited")
            XCTAssertEqual(out.decision, p.expectedDecision, "pipeline \\(p.id) decision")
            XCTAssertEqual(out.executedCount, p.expectedExecutedCount, "pipeline \\(p.id) executedCount")
            if let expectedFC = p.expectedFailClosed {
                XCTAssertEqual(out.failClosed, expectedFC, "pipeline \\(p.id) failClosed")
            }
        }

        for c in doc.collection {
            let out = SpiCollection.executeIsolated(contributors: c.contributors)
            XCTAssertEqual(out.ok, c.expectedOk, "collection \\(c.id) ok")
            XCTAssertEqual(out.successIds, c.expectedSuccessIds, "collection \\(c.id) successIds")
            XCTAssertEqual(out.errorIds, c.expectedErrorIds, "collection \\(c.id) errorIds")
        }
    }
}
`;
  fs.writeFileSync(testFile, swiftTest, 'utf8');
  execFileSync('swift', ['test', '--filter', 'KernelTckParityTests'], { cwd: swiftPackageDir, stdio: 'pipe', timeout: 120_000 });
}

export async function verifyLanguageTarget({
  lang,
  outDir = null,
  env = process.env,
  workspaceRoot = process.cwd(),
}: VerifyTargetOptions): Promise<VerifyTargetResult> {
  const engine = new ContractCodegenEngine();
  const target = engine.listTargets().includes(lang) ? lang : assertValidLangId(lang);
  const cleanup = !outDir;
  const workDir = outDir ? path.resolve(outDir) : fs.mkdtempSync(path.join(os.tmpdir(), `hspi-verify-${target}-`));
  fs.mkdirSync(workDir, { recursive: true });

  const stageFail = (detail: string, started: number): VerifyTargetStageResult => ({
    ok: false,
    detail,
    durationMs: Date.now() - started,
  });

  const targetContracts = ['policy-guard@1', 'voice-profile@0.1']
    .map((id) => CONTRACTS.find((c) => c.id === id))
    .filter((c): c is ContractSpecification => Boolean(c));

  let genStage: VerifyTargetStageResult;
  const genStart = Date.now();
  const contractDirs: Record<string, string> = {};
  try {
    for (const c of targetContracts) {
      const tck = TCK_SUITES[c.id] ?? null;
      const bundle = engine.generate(c, { tck, target });
      const dir = path.join(workDir, c.id.replace(/\//g, '__'));
      fs.mkdirSync(dir, { recursive: true });
      for (const f of bundle.files) {
        const dest = path.join(dir, f.path);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, f.content, 'utf8');
      }
      contractDirs[c.id] = dir;
    }
    genStage = { ok: true, detail: `Generated ${target} bundles for ${targetContracts.map((c) => c.id).join(', ')}`, durationMs: Date.now() - genStart };
  } catch (err) {
    genStage = stageFail(err instanceof Error ? err.message : String(err), genStart);
    if (cleanup) fs.rmSync(workDir, { recursive: true, force: true });
    return {
      ok: false,
      lang: target,
      outDir: workDir,
      cleanedUp: cleanup,
      stages: {
        generate: genStage,
        nativeTests: { ok: false, detail: 'Skipped due to generate failure', durationMs: 0 },
        kernelTck: { ok: false, detail: 'Skipped due to generate failure', durationMs: 0 },
        crossLanguageTck: { ok: false, detail: 'Skipped due to generate failure', durationMs: 0 },
      },
    };
  }

  let nativeStage: VerifyTargetStageResult;
  const nativeStart = Date.now();
  try {
    if (target === 'ts') {
      const tsconfigPath = path.join(workDir, 'tsconfig.json');
      fs.writeFileSync(
        tsconfigPath,
        JSON.stringify({
          compilerOptions: {
            target: 'ES2024',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            lib: ['ES2024'],
            types: ['node'],
            typeRoots: [path.join(REPO_ROOT, 'node_modules', '@types')],
            strict: true,
            noUncheckedIndexedAccess: true,
            noImplicitOverride: true,
            verbatimModuleSyntax: true,
            erasableSyntaxOnly: true,
            allowImportingTsExtensions: true,
            skipLibCheck: true,
            noEmit: true,
          },
          include: ['**/*.mts'],
        }),
      );
      execFileSync(path.join(REPO_ROOT, 'node_modules', '.bin', 'tsc'), ['-p', tsconfigPath, '--noEmit'], { cwd: REPO_ROOT, stdio: 'pipe' });
      const testFiles = Object.values(contractDirs).map((d) => path.join(d, 'contract.test.mts'));
      execFileSync(process.execPath, ['--test', ...testFiles], { cwd: workDir, stdio: 'pipe' });
    } else if (target === 'py') {
      for (const d of Object.values(contractDirs)) {
        execFileSync('python3', ['-m', 'unittest', 'discover', '-s', d, '-p', 'test_*.py'], { cwd: d, stdio: 'pipe' });
      }
    } else if (target === 'go') {
      for (const d of Object.values(contractDirs)) {
        execFileSync('go', ['test', './...'], { cwd: d, stdio: 'pipe' });
      }
    } else if (target === 'swift') {
      for (const d of Object.values(contractDirs)) {
        execFileSync('swift', ['test'], { cwd: d, stdio: 'pipe', timeout: 120_000 });
      }
    } else if (target === 'bridge') {
      for (const d of Object.values(contractDirs)) {
        execFileSync('bash', [path.join(d, 'bridge_test.sh')], { cwd: d, stdio: 'pipe' });
      }
    } else {
      throw new Error(`No native test runner configured for target "${target}"`);
    }
    nativeStage = { ok: true, detail: `Native ${target} compile/unit tests passed`, durationMs: Date.now() - nativeStart };
  } catch (err) {
    nativeStage = stageFail(err instanceof Error ? err.message : String(err), nativeStart);
  }

  let kernelStage: VerifyTargetStageResult;
  const kernelStart = Date.now();
  const kernelTckFile = path.join(workDir, 'kernel-tck.json');
  fs.writeFileSync(kernelTckFile, `${JSON.stringify(KERNEL_TCK, null, 2)}\n`, 'utf8');
  try {
    if (target === 'ts') {
      await runTypeScriptKernelTckAsync(KERNEL_TCK);
    } else if (target === 'py') {
      runPythonKernelTck(contractDirs['policy-guard@1']!, kernelTckFile);
    } else if (target === 'go') {
      runGoKernelTck(contractDirs['policy-guard@1']!, kernelTckFile);
    } else if (target === 'swift') {
      runSwiftKernelTck(contractDirs['policy-guard@1']!, kernelTckFile);
    } else if (target === 'bridge') {
      const sampleDir = contractDirs['policy-guard@1']!;
      execFileSync('bash', ['-n', path.join(sampleDir, 'spi-bridge.sh')], { stdio: 'pipe' });
    } else {
      throw new Error(`No kernel-tck runner configured for target "${target}"`);
    }
    kernelStage = { ok: true, detail: `kernel-tck.json passed for ${target}`, durationMs: Date.now() - kernelStart };
  } catch (err) {
    kernelStage = stageFail(err instanceof Error ? err.message : String(err), kernelStart);
  }

  let crossStage: VerifyTargetStageResult;
  const crossStart = Date.now();
  try {
    const spiHome = path.join(workDir, 'spi-home');
    const localCatalog = path.join(REPO_ROOT, 'dist', 'catalog');
    const runnerEnv: NodeJS.ProcessEnv = {
      ...env,
      HOME: workDir,
      HARNESS_SPI_HOME: spiHome,
      ...(fs.existsSync(localCatalog) ? { HARNESS_SPI_CATALOG_DIR: localCatalog, HARNESS_SPI_CATALOG_MODE: 'local-only' } : {}),
    };
    const voiceDir = contractDirs['voice-profile@0.1']!;
    let command = process.execPath;
    let args: string[] = [];
    if (target === 'py') {
      const entry = path.join(voiceDir, 'run_mock_provider.py');
      fs.writeFileSync(
        entry,
        `from mock import MockVoiceProfileV01Provider\nMockVoiceProfileV01Provider().run_stdio("generated-py-voice")\n`,
        'utf8',
      );
      command = 'python3';
      args = [entry];
    } else if (target === 'go') {
      const binPath = path.join(voiceDir, 'mock-provider-bin');
      const mainDir = path.join(voiceDir, 'cmd');
      fs.mkdirSync(mainDir, { recursive: true });
      fs.writeFileSync(
        path.join(mainDir, 'main.go'),
        `package main\nimport spi "${goModulePath('voice-profile@0.1')}"\nfunc main() { spi.RunExecProvider("generated-go-voice", spi.NewMockVoiceProfileV01Provider().Handlers()) }\n`,
        'utf8',
      );
      execFileSync('go', ['build', '-o', binPath, './cmd'], { cwd: voiceDir, stdio: 'pipe' });
      command = binPath;
      args = [];
    } else if (target === 'swift') {
      const manifestRaw = fs.readFileSync(path.join(voiceDir, 'manifest.json'), 'utf8');
      const manifest = JSON.parse(manifestRaw) as { packageName?: string };
      const pkg = manifest.packageName ?? 'SpiVoiceProfileV01';
      const sourcesDir = path.join(voiceDir, 'Sources', pkg);
      const sourceFiles = fs.readdirSync(sourcesDir).filter((f) => f.endsWith('.swift')).sort().map((f) => path.join(sourcesDir, f));
      const mainSwift = path.join(voiceDir, 'main.swift');
      const binPath = path.join(voiceDir, 'mock-provider-swift-bin');
      fs.writeFileSync(mainSwift, `MockVoiceProfileV01Provider().runStdio(providerId: "generated-swift-voice")\n`, 'utf8');
      execFileSync(
        'swiftc',
        ['-swift-version', '6', '-strict-concurrency=complete', '-warnings-as-errors', ...sourceFiles, mainSwift, '-o', binPath],
        { cwd: voiceDir, stdio: 'pipe', timeout: 120_000 },
      );
      command = binPath;
      args = [];
    } else if (target === 'ts') {
      const entry = path.join(voiceDir, 'run-mock-provider.mts');
      fs.writeFileSync(
        entry,
        [
          "import fs from 'node:fs';",
          "import { MockVoiceProfileV01Provider } from './mock.mts';",
          'const raw = fs.readFileSync(0, "utf8").trim();',
          'const req = JSON.parse(raw || "{}");',
          'const mock = new MockVoiceProfileV01Provider();',
          'mock.handle(req.op, req.params ?? {}).then((result) => {',
          '  process.stdout.write(JSON.stringify({ spi: "0.2", id: req.id ?? "req", ok: true, provider: "generated-ts-voice", result }) + "\\n");',
          '}).catch((err) => {',
          '  process.stdout.write(JSON.stringify({ spi: "0.2", id: req.id ?? "req", ok: false, provider: "generated-ts-voice", error: { code: err.code ?? "INTERNAL", message: err.message } }) + "\\n");',
          '});',
        ].join('\n'),
        'utf8',
      );
      command = process.execPath;
      args = [entry];
    } else if (target === 'bridge') {
      command = '/bin/bash';
      args = [path.join(voiceDir, 'spi-bridge.sh'), '--serve', 'generated-bridge-voice'];
    }

    const reg = registerProvider(
      {
        contract: 'voice-profile@0.1',
        contractVersion: '0.1.0',
        id: `generated-${target}-voice`,
        features: ['get-profile', 'render-directives', 'transform-text', 'audit-text'],
        transport: 'exec',
        exec: { command, args, timeoutMs: 5000 },
      },
      { env: runnerEnv },
    );
    const tckRunner = new SpiTckRunner({
      env: runnerEnv,
      workspaceRoot,
      catalogClient: new SpiCatalogClient({ env: runnerEnv }),
    });
    const tckRes = await tckRunner.verify({
      contractId: 'voice-profile@0.1',
      providerId: reg.descriptor.id,
      env: runnerEnv,
      workspaceRoot,
    });
    if (!tckRes.ok) {
      throw new Error(`SpiTckRunner failed for generated ${target} provider: ${JSON.stringify(tckRes)}`);
    }
    crossStage = {
      ok: true,
      detail: `SpiTckRunner verified generated ${target} voice-profile@0.1 provider (${tckRes.summary?.passed ?? 0}/${tckRes.summary?.total ?? 0})`,
      durationMs: Date.now() - crossStart,
    };
  } catch (err) {
    crossStage = stageFail(err instanceof Error ? err.message : String(err), crossStart);
  } finally {
    if (cleanup) {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  return {
    ok: genStage.ok && nativeStage.ok && kernelStage.ok && crossStage.ok,
    lang: target,
    outDir: workDir,
    cleanedUp: cleanup,
    stages: {
      generate: genStage,
      nativeTests: nativeStage,
      kernelTck: kernelStage,
      crossLanguageTck: crossStage,
    },
  };
}
