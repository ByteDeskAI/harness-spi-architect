import type {
  ContractIR,
  IrClosedEnumModel,
  IrModel,
  IrNamedStructModel,
  IrOpenEnumModel,
  IrPrimitiveType,
  IrTaggedUnionModel,
} from '../ir.mts';
import { toCamelCase } from '../normalizer.mts';
import type {
  CodegenOptions,
  EmitterContext,
  GeneratedArtifactBundle,
  GeneratedFile,
  LanguageTarget,
} from '../target.mts';
import { renderTsType } from './ts.mts';

function emitBashBridge(ir: ContractIR): string {
  const cid = ir.contract.id;
  const ops = ir.operations.map((o) => o.name);
  const firstFix = (ir.tck?.fixtures ?? []).find((f) => f.expectOk);
  const sampleResult = firstFix?.result ? JSON.stringify(firstFix.result) : '{"ok":true}';
  const opCases = ops
    .map((op) => {
      const fix = (ir.tck?.fixtures ?? []).find((f) => f.op === op && f.expectOk);
      const resJson = fix?.result ? JSON.stringify(fix.result) : '{"ok":true}';
      return `      ${op}) printf '{"spi":"0.2","id":"%s","ok":true,"provider":"%s","result":%s}\\n' "$req_id" "$provider_id" '${resJson.replace(/'/g, "'\\''")}' ;;`;
    })
    .join('\n');

  return `#!/usr/bin/env bash
# Tier-A ~60-LOC Bash CLI Bridge Kernel for ${cid} (v${ir.contract.version})
set -euo pipefail
CONTRACT_ID="${cid}"
HARNESS_SPI_BIN="\${HARNESS_SPI_BIN:-harness-spi}"

spi_invoke() {
  local op="$1"
  local params="\${2:-"{}"}"
  "$HARNESS_SPI_BIN" invoke "$CONTRACT_ID" "$op" --params "$params" --json
}

spi_run_provider() {
  local provider_id="\${1:-${ir.contract.slug}-bash-bridge}"
  local line req_id op
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    req_id="$(printf '%s' "$line" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("id","req"))')"
    op="$(printf '%s' "$line" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("op",""))')"
    case "$op" in
      spi.ping) printf '{"spi":"0.2","id":"%s","ok":true,"provider":"%s","result":{"pong":true}}\\n' "$req_id" "$provider_id" ;;
${opCases}
      *) printf '{"spi":"0.2","id":"%s","ok":false,"provider":"%s","error":{"code":"UNSUPPORTED_OP","message":"Unsupported op"}}\\n' "$req_id" "$provider_id" ;;
    esac
  done
}

if [ "\${1:-}" = "--serve" ]; then
  spi_run_provider "\${2:-${ir.contract.slug}-bash-bridge}"
elif [ "\${1:-}" = "--sample" ]; then
  printf '%s\\n' '${sampleResult.replace(/'/g, "'\\''")}'
fi
`;
}

function emitRubyBridge(ir: ContractIR): string {
  const cid = ir.contract.id;
  const p = ir.contract.pascalName;
  const firstFix = (ir.tck?.fixtures ?? []).find((f) => f.expectOk);
  const sampleResult = firstFix?.result ? JSON.stringify(firstFix.result) : '{"ok":true}';
  const opMethods = ir.operations
    .map((op) => {
      const m = op.name.replace(/[^a-zA-Z0-9]+/g, '_').toLowerCase();
      return `  def ${m}(params = {}); invoke(${JSON.stringify(op.name)}, params); end`;
    })
    .join('\n');

  return `# Tier-A ~60-LOC Ruby CLI Bridge Kernel for ${cid} (v${ir.contract.version})
require 'json'
require 'open3'

class ${p}BridgeClient
  CONTRACT_ID = ${JSON.stringify(cid)}
  def initialize(bin: ENV.fetch('HARNESS_SPI_BIN', 'harness-spi'))
    @bin = bin
  end

  def invoke(op, params = {})
    out, _err, _st = Open3.capture3(@bin, 'invoke', CONTRACT_ID, op.to_s, '--params', JSON.generate(params), '--json')
    JSON.parse(out)
  end

${opMethods}
end

module ${p}BridgeProvider
  SAMPLE_RESULT = JSON.parse(${JSON.stringify(sampleResult)})
  def self.run(provider_id = ${JSON.stringify(`${ir.contract.slug}-ruby-bridge`)}, &handler)
    $stdin.each_line do |line|
      trimmed = line.strip
      next if trimmed.empty?
      req = JSON.parse(trimmed)
      op = req['op'].to_s
      if op == 'spi.ping'
        $stdout.puts(JSON.generate({ spi: '0.2', id: req['id'], ok: true, provider: provider_id, result: { pong: true } }))
      else
        begin
          res = handler ? handler.call(op, req['params'] || {}) : nil
          $stdout.puts(JSON.generate({ spi: '0.2', id: req['id'], ok: true, provider: provider_id, result: res }))
        rescue KeyError
          $stdout.puts(JSON.generate({ spi: '0.2', id: req['id'], ok: false, provider: provider_id, error: { code: 'UNSUPPORTED_OP', message: "Unsupported op: #{op}" } }))
        end
      end
      $stdout.flush
    end
  end
end
`;
}

function emitRustBridge(ir: ContractIR): string {
  const cid = ir.contract.id;
  const p = ir.contract.pascalName;
  return `// Tier-A ~60-LOC Rust CLI Bridge Kernel for ${cid} (v${ir.contract.version})
use std::io::{self, BufRead, Write};
use std::process::Command;

pub const CONTRACT_ID: &str = ${JSON.stringify(cid)};

pub fn invoke_cli_bridge(op: &str, params_json: &str) -> io::Result<String> {
    let bin = std::env::var("HARNESS_SPI_BIN").unwrap_or_else(|_| "harness-spi".to_string());
    let output = Command::new(bin)
        .args(["invoke", CONTRACT_ID, op, "--params", params_json, "--json"])
        .output()?;
    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

pub fn run_bridge_stdio<F>(provider_id: &str, mut dispatch: F) -> io::Result<()>
where
    F: FnMut(&str) -> Result<String, (&'static str, String)>,
{
    let stdin = io::stdin();
    let mut stdout = io::stdout();
    for line in stdin.lock().lines() {
        let trimmed = line?;
        if trimmed.trim().is_empty() {
            continue;
        }
        if trimmed.contains("\\"spi.ping\\"") {
            writeln!(stdout, "{{\\"spi\\":\\"0.2\\",\\"id\\":\\"ping\\",\\"ok\\":true,\\"provider\\":\\"{}\\",\\"result\\":{{\\"pong\\":true}}}}", provider_id)?;
        } else {
            match dispatch(&trimmed) {
                Ok(result_json) => writeln!(stdout, "{{\\"spi\\":\\"0.2\\",\\"id\\":\\"req\\",\\"ok\\":true,\\"provider\\":\\"{}\\",\\"result\\":{}}}", provider_id, result_json)?,
                Err((code, msg)) => writeln!(stdout, "{{\\"spi\\":\\"0.2\\",\\"id\\":\\"req\\",\\"ok\\":false,\\"provider\\":\\"{}\\",\\"error\\":{{\\"code\\":\\"{}\\",\\"message\\":\\"{}\\"}}}}", provider_id, code, msg.replace('"', "\\\\\\""))?,
            }
        }
        stdout.flush()?;
    }
    Ok(())
}

pub struct ${p}BridgeInfo;
`;
}

function emitSwiftBridge(ir: ContractIR): string {
  const cid = ir.contract.id;
  const p = ir.contract.pascalName;
  return `// Tier-A ~60-LOC Swift CLI Bridge Kernel for ${cid} (v${ir.contract.version})
import Foundation

public enum ${p}Bridge {
    public static let contractId = ${JSON.stringify(cid)}

    public static func invoke(op: String, paramsJson: String = "{}") throws -> String {
        let proc = Process()
        let bin = ProcessInfo.processInfo.environment["HARNESS_SPI_BIN"] ?? "harness-spi"
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        proc.arguments = [bin, "invoke", contractId, op, "--params", paramsJson, "--json"]
        let pipe = Pipe()
        proc.standardOutput = pipe
        try proc.run()
        proc.waitUntilExit()
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        return String(data: data, encoding: .utf8) ?? "{}"
    }

    public static func runStdio(providerId: String, handler: (String) -> String?) {
        while let line = readLine(), !line.trimmingCharacters(in: .whitespaces).isEmpty {
            if line.contains("\\"spi.ping\\"") {
                print("{\\"spi\\":\\"0.2\\",\\"id\\":\\"ping\\",\\"ok\\":true,\\"provider\\":\\"\\(providerId)\\",\\"result\\":{\\"pong\\":true}}")
            } else if let resJson = handler(line) {
                print("{\\"spi\\":\\"0.2\\",\\"id\\":\\"req\\",\\"ok\\":true,\\"provider\\":\\"\\(providerId)\\",\\"result\\":\\(resJson)}")
            } else {
                print("{\\"spi\\":\\"0.2\\",\\"id\\":\\"req\\",\\"ok\\":false,\\"provider\\":\\"\\(providerId)\\",\\"error\\":{\\"code\\":\\"UNSUPPORTED_OP\\",\\"message\\":\\"Unsupported op\\"}}")
            }
            fflush(stdout)
        }
    }
}
`;
}

function emitBridgeTestScript(ir: ContractIR): string {
  const firstOp = ir.operations[0]?.name ?? 'ping';
  return `#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
bash -n "$DIR/spi-bridge.sh"
OUT="$(printf '{"spi":"0.2","id":"b1","op":"%s","params":{}}\\n' '${firstOp}' | bash "$DIR/spi-bridge.sh" --serve mock-bridge)"
printf '%s' "$OUT" | python3 -c 'import json,sys; d=json.loads(sys.stdin.read()); assert d["ok"] is True, d'
BAD="$(printf '{"spi":"0.2","id":"b2","op":"__tck_nonexistent_op__","params":{}}\\n' | bash "$DIR/spi-bridge.sh" --serve mock-bridge)"
printf '%s' "$BAD" | python3 -c 'import json,sys; d=json.loads(sys.stdin.read()); assert d["ok"] is False and d["error"]["code"]=="UNSUPPORTED_OP", d'
if command -v ruby >/dev/null 2>&1; then
  ruby -c "$DIR/spi_bridge.rb" >/dev/null
fi
`;
}

export class BridgeTarget implements LanguageTarget {
  readonly id = 'bridge';
  readonly displayName = 'Tier-A CLI Bridge (Bash / Ruby / Rust / Swift)';
  readonly fileExtension = '.sh';

  mapPrimitive(type: IrPrimitiveType): string {
    return type.primitive;
  }

  emitStruct(model: IrNamedStructModel, _ctx: EmitterContext): string {
    return `struct ${model.name} { ${model.fields.map((f) => f.name).join(', ')} }`;
  }

  emitClosedEnum(model: IrClosedEnumModel): string {
    return `enum ${model.name} { ${model.values.join(' | ')} }`;
  }

  emitOpenEnum(model: IrOpenEnumModel): string {
    return `open-enum ${model.name} { ${model.values.join(' | ')} | string }`;
  }

  emitTaggedUnion(model: IrTaggedUnionModel, _ctx: EmitterContext): string {
    return `union ${model.name} (${model.discriminator})`;
  }

  emitValidator(model: IrModel): string {
    return `validate ${toCamelCase(model.name)} via harness-spi validate envelope`;
  }

  emitConsumerPort(ir: ContractIR, _ctx: EmitterContext): string {
    return emitBashBridge(ir);
  }

  emitProviderBase(ir: ContractIR, _ctx: EmitterContext): string {
    return emitRubyBridge(ir);
  }

  emitMockDouble(ir: ContractIR, _ctx: EmitterContext): string {
    return emitRustBridge(ir);
  }

  emitTckSuite(ir: ContractIR, _ctx: EmitterContext): string {
    return emitBridgeTestScript(ir);
  }

  emitManifest(ir: ContractIR, ctx: EmitterContext): GeneratedFile {
    const doc = {
      generator: 'harness-spi/codegen-core',
      target: this.id,
      irVersion: ir.irVersion,
      contract: ir.contract.id,
      contractVersion: ir.contract.version,
      bridges: ['spi-bridge.sh', 'spi_bridge.rb', 'spi_bridge.rs', 'spi_bridge.swift'],
      packageName: ctx.options.packageName ?? ir.contract.slug,
    };
    return {
      path: 'manifest.json',
      content: `${JSON.stringify(doc, null, 2)}\n`,
      kind: 'manifest',
    };
  }

  emitBundle(ir: ContractIR, options: CodegenOptions = {}): GeneratedArtifactBundle {
    const ctx: EmitterContext = { ir, options, renderType: renderTsType };
    const files: GeneratedFile[] = [
      { path: 'spi-bridge.sh', content: emitBashBridge(ir), kind: 'kernel' },
      { path: 'spi_bridge.rb', content: emitRubyBridge(ir), kind: 'client' },
      { path: 'spi_bridge.rs', content: emitRustBridge(ir), kind: 'provider' },
      { path: 'spi_bridge.swift', content: emitSwiftBridge(ir), kind: 'models' },
    ];
    if (options.emitTests !== false) {
      files.push({ path: 'bridge_test.sh', content: emitBridgeTestScript(ir), kind: 'tck' });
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
