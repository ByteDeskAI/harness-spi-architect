// Harness SPI Codegen Profile (`harness-spi/codegen`).
// Wraps the SPI-agnostic `harness-spi/codegen-core` engine with SPI Ports, ExecProviderBase,
// Capabilities Manifests, Provider Descriptors, and Built-In Contract Registry generation.

export {
  SpiCodegenProfile,
  type SpiCodegenOptions,
  type SpiGeneratedBundle,
} from './profile.mts';

export { emitBuiltInContractsRegistryFile } from './registry-emitter.mts';

export {
  runGoKernelTck,
  runPythonKernelTck,
  runSwiftKernelTck,
  runTypeScriptKernelTck,
  runTypeScriptKernelTckAsync,
  scaffoldLanguageTarget,
  verifyLanguageTarget,
  type AddTargetOptions,
  type AddTargetResult,
  type VerifyTargetOptions,
  type VerifyTargetResult,
  type VerifyTargetStageResult,
} from './bootstrapper.mts';
