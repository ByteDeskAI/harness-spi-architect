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
  return String.raw`// Tier-A Swift 6 CLI Bridge for ${cid} (v${ir.contract.version})
import Foundation

public enum ${p}Bridge {
    public static let contractId = ${JSON.stringify(cid)}

    public enum InvocationError: LocalizedError {
        case launch(executable: String, reason: String)
        case readFailed(String)
        case nonzeroExit(status: Int32, stdout: String, stderr: String)
        case invalidUTF8
        case invalidJSON

        public var errorDescription: String? {
            switch self {
            case let .launch(bin, reason): return "Could not launch \(bin): \(reason)"
            case let .readFailed(reason): return "Could not read CLI output: \(reason)"
            case let .nonzeroExit(status, output, diagnostics):
                return "CLI exited with status \(status): \(diagnostics.isEmpty ? output : diagnostics)"
            case .invalidUTF8: return "CLI output is not valid UTF-8"
            case .invalidJSON: return "CLI output is not valid JSON"
            }
        }
    }

    private static func executable(_ bin: String, path: String) throws(InvocationError) -> URL {
        if bin.contains("/") { return URL(fileURLWithPath: bin) }
        for directory in path.split(separator: ":", omittingEmptySubsequences: false) {
            let url = URL(fileURLWithPath: String(directory), isDirectory: true).appendingPathComponent(bin)
            if FileManager.default.isExecutableFile(atPath: url.path) { return url }
        }
        throw .launch(executable: bin, reason: "Executable not found on PATH")
    }

    private struct CapturedOutput {
        private(set) var stdout = Data()
        private(set) var stderr = Data()

        // Read whichever pipe is ready until both reach EOF, then wait for the child.
        init(output: Pipe, diagnostics: Pipe) throws {
            let handles = [output.fileHandleForReading, diagnostics.fileHandleForReading]
            var streams = handles.map { pollfd(fd: $0.fileDescriptor, events: Int16(POLLIN), revents: 0) }
            while streams.contains(where: { $0.fd >= 0 }) {
                guard poll(&streams, nfds_t(handles.count), -1) >= 0 else {
                    if errno == EINTR { continue }
                    throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
                }
                for index in streams.indices where streams[index].revents != 0 {
                    let data = handles[index].availableData
                    if data.isEmpty { streams[index].fd = -1 }
                    else if index == 0 { stdout.append(data) }
                    else { stderr.append(data) }
                }
            }
        }
    }

    public static func invoke(op: String, paramsJson: String = "{}") throws(InvocationError) -> String {
        let environment = ProcessInfo.processInfo.environment
        let bin = environment["HARNESS_SPI_BIN"] ?? "harness-spi"
        let proc = Process()
        proc.executableURL = try executable(bin, path: environment["PATH"] ?? "/usr/bin:/bin")
        proc.arguments = ["invoke", contractId, op, "--params", paramsJson, "--json"]
        let output = Pipe()
        let diagnostics = Pipe()
        proc.standardInput = FileHandle.nullDevice
        proc.standardOutput = output
        proc.standardError = diagnostics
        do { try proc.run() }
        catch { throw .launch(executable: bin, reason: error.localizedDescription) }

        let captured: CapturedOutput
        do { captured = try CapturedOutput(output: output, diagnostics: diagnostics) }
        catch {
            proc.terminate()
            proc.waitUntilExit()
            throw .readFailed(error.localizedDescription)
        }
        proc.waitUntilExit()
        let data = captured.stdout
        guard proc.terminationReason == .exit, proc.terminationStatus == 0 else {
            throw .nonzeroExit(
                status: proc.terminationStatus,
                stdout: String(decoding: data, as: UTF8.self),
                stderr: String(decoding: captured.stderr, as: UTF8.self)
            )
        }
        guard let text = String(data: data, encoding: .utf8) else { throw .invalidUTF8 }
        guard (try? JSONSerialization.jsonObject(with: data, options: .fragmentsAllowed)) != nil else {
            throw .invalidJSON
        }
        return text
    }

    private struct Request: Decodable {
        let id: String
        let op: String?

        private enum CodingKeys: CodingKey { case id, op }

        init(from decoder: Decoder) throws {
            let fields = try decoder.container(keyedBy: CodingKeys.self)
            id = try fields.decode(String.self, forKey: .id)
            op = try? fields.decode(String.self, forKey: .op)
        }
    }

    private enum Reply {
        case success(String)
        case failure(code: String, message: String)

        func encode(id: String, provider: String) throws -> Data {
            let encoder = JSONEncoder()
            func quoted(_ value: String) throws -> String {
                String(decoding: try encoder.encode(value), as: UTF8.self)
            }
            let header = try #"{"spi":"0.2","id":\#(quoted(id)),"provider":\#(quoted(provider)),"#
            let body: String
            switch self {
            case let .success(json):
                body = #""ok":true,"result":\#(json)}"#
            case let .failure(code, message):
                body = try #""ok":false,"error":{"code":\#(quoted(code)),"message":\#(quoted(message))}}"#
            }
            return Data((header + body + "\n").utf8)
        }
    }

    private static func dispatch(_ op: String?, line: String, handler: (String) -> String?) -> Reply {
        guard let op, !op.isEmpty else {
            return .failure(code: "INVALID_REQUEST", message: "Invalid request")
        }
        if op == "spi.ping" { return .success(#"{"pong":true}"#) }
        guard let json = handler(line) else {
            return .failure(code: "UNSUPPORTED_OP", message: "Unsupported op")
        }
        // Validate and compact the handler's single JSON value before framing it as NDJSON.
        do {
            let value = try JSONSerialization.jsonObject(with: Data(json.utf8), options: .fragmentsAllowed)
            let data = try JSONSerialization.data(withJSONObject: value, options: .fragmentsAllowed)
            return .success(String(decoding: data, as: UTF8.self))
        } catch {
            return .failure(code: "INTERNAL", message: "Invalid handler result")
        }
    }

    public static func runStdio(providerId: String, handler: (String) -> String?) {
        let decoder = JSONDecoder()
        while let line = readLine() {
            if line.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { continue }
            let request = try? decoder.decode(Request.self, from: Data(line.utf8))
            let reply = dispatch(request?.op, line: line, handler: handler)
            do {
                let frame = try reply.encode(id: request?.id ?? "parse-error", provider: providerId)
                try FileHandle.standardOutput.write(contentsOf: frame)
            } catch {
                FileHandle.standardError.write(Data("Could not write SPI response: \(error)\n".utf8))
                return
            }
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
