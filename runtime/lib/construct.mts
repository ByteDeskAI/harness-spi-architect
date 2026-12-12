// Contract-bound Plugin Construction Planner hydrated from HTTP /v0.1/bundle (or cached/local mirror).
import { createCatalogClient } from './catalog-client.mts';
import { SPI_VERSION, contractSlug } from './paths.mts';
import type { BaseObjectImplementation, ConstructionBundleTckSummary } from './search-engine.mts';
import { channelToDefaultVersion, parseContractRef } from './semver.mts';
import type { CapabilitiesManifest, Cardinality, FailMode, ProviderDescriptor, SpiVersion } from './types.mts';

const EXT_BY_LANG: Record<string, string> = {
  esm: 'mjs',
  js: 'mjs',
  ts: 'mts',
  mts: 'mts',
  python: 'py',
  go: 'go',
  bash: 'sh',
  json: 'json',
};

export interface PlanPluginConstructionOptions {
  readonly contractId: string;
  readonly version?: string | null;
  readonly role?: string;
  readonly pluginName?: string | null;
  readonly providerId?: string | null;
  readonly lang?: string;
  readonly transport?: string;
  readonly features?: readonly string[] | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
}

export interface PlannedPluginFile {
  readonly path: string;
  readonly purpose: string;
}

export interface PlannedBaseObject {
  readonly id: string;
  readonly name: string;
  readonly summary?: string;
  readonly implementations?: Record<string, BaseObjectImplementation>;
}

export interface PluginConstructionPlan {
  readonly pluginName: string;
  readonly providerId: string | null;
  readonly contract: string;
  readonly contractVersion: string | null;
  readonly cardinality: Cardinality;
  readonly failMode: FailMode;
  readonly role: string;
  readonly lang: string;
  readonly transport: string;
  readonly features: string[];
  readonly files: PlannedPluginFile[];
  readonly capabilities: CapabilitiesManifest;
  readonly sampleDescriptor: ProviderDescriptor | null;
  readonly baseObjects: PlannedBaseObject[];
  readonly aiHints: Record<string, unknown>;
  readonly verifyCommand: string;
  readonly tckSummary: ConstructionBundleTckSummary | null;
}

export interface ConstructPlanSuccess {
  readonly ok: true;
  readonly spiVersion: SpiVersion;
  readonly source: string;
  readonly plan: PluginConstructionPlan;
}

export interface ConstructPlanFailure {
  readonly ok: false;
  readonly error?: string;
  readonly code?: string;
  readonly resolvedUri?: string | null;
}

export type ConstructPlanResult = ConstructPlanSuccess | ConstructPlanFailure;

export async function planPluginConstruction({
  contractId,
  version = null,
  role = 'provider',
  pluginName = null,
  providerId = null,
  lang = 'esm',
  transport = 'exec',
  features = null,
  env = process.env,
  cwd = process.cwd(),
}: PlanPluginConstructionOptions): Promise<ConstructPlanResult> {
  const ref = parseContractRef(contractId);
  const targetVersion = version || ref?.contractVersion || null;

  const client = createCatalogClient({ env });
  const bundle = await client.getConstructionBundle({ contractId, version: targetVersion, role, lang, transport, cwd });
  if (!bundle.ok) return bundle;

  const contract = bundle.contract;
  const channel = contract.id || ref?.contract || contractId;
  const resolvedContractVersion = contract.version || targetVersion || channelToDefaultVersion(channel);
  const slug = contractSlug(channel);
  const baseStem = slug.replace(/@(?:[1-9][0-9]*|0\.(?:0|[1-9][0-9]*))$/, '');
  const cleanName = pluginName || `my-${baseStem}-${role}`;
  const cleanProviderId = providerId || cleanName;
  const ext = EXT_BY_LANG[lang] || 'mjs';
  const selectedFeatures =
    Array.isArray(features) && features.length > 0 ? [...features] : [...(contract.features?.required || [])];

  const capabilities: CapabilitiesManifest = {
    spiVersion: SPI_VERSION,
    plugin: cleanName,
    version: '0.1.0',
    ...(role === 'consumer'
      ? {
          consumes: [
            {
              contract: channel,
              contractRange: ref?.contractRange || `^${resolvedContractVersion}`,
              cardinality: contract.cardinality,
              required: false,
              requiredFeatures: contract.features?.required || [],
              optionalFeatures: contract.features?.optional || [],
              fallback: `builtin-${baseStem}-fallback`,
            },
          ],
          ...(Array.isArray(contract.events) && contract.events.length > 0
            ? { subscribes: [{ contract: channel, events: contract.events.slice(0, 2).map((e) => e.type) }] }
            : {}),
        }
      : {
          provides: [
            {
              contract: channel,
              ...(resolvedContractVersion ? { contractVersion: resolvedContractVersion } : {}),
              id: cleanProviderId,
              priority: 100,
              stage: role === 'pipeline-guard' ? 'policy' : 'default',
              features: selectedFeatures,
              transports: [transport],
            },
          ],
        }),
  };

  let sampleDescriptor: ProviderDescriptor | null = null;
  if (role !== 'consumer') {
    sampleDescriptor = {
      spiVersion: SPI_VERSION,
      contract: channel,
      ...(resolvedContractVersion ? { contractVersion: resolvedContractVersion } : {}),
      id: cleanProviderId,
      name: cleanName,
      version: '0.1.0',
      enabled: true,
      priority: 100,
      features: selectedFeatures,
      transport,
      ...(transport === 'static'
        ? { static: Object.fromEntries((contract.features?.required || []).map((op) => [op, {}])) }
        : transport === 'exec'
          ? {
              exec: {
                command: lang === 'python' ? 'python3' : lang === 'bash' ? 'bash' : 'node',
                args: [`/path/to/${cleanName}/scripts/spi-provider.${ext}`],
                timeoutMs: 3000,
              },
            }
          : transport === 'ipc'
            ? {
                ipc: {
                  protocol: 'unix' as const,
                  socketPath: `~/.config/harness-spi/run/${cleanProviderId}.sock`,
                  timeoutMs: 1500,
                },
              }
            : {
                state: { registryFile: `~/.config/${cleanProviderId}/registry.json` },
              }),
    };
  }

  const files: PlannedPluginFile[] = (bundle.template?.files || []).map((f) => ({
    path: f.path.replace('<ext>', ext).replace('<contract-slug>', slug).replace('<id>', cleanProviderId),
    purpose: f.purpose,
  }));

  return {
    ok: true,
    spiVersion: SPI_VERSION,
    source: bundle.meta?.source || 'catalog',
    plan: {
      pluginName: cleanName,
      providerId: role === 'consumer' ? null : cleanProviderId,
      contract: channel,
      contractVersion: resolvedContractVersion,
      cardinality: contract.cardinality,
      failMode: contract.failMode,
      role,
      lang,
      transport,
      features: selectedFeatures,
      files,
      capabilities,
      sampleDescriptor,
      baseObjects: Object.entries(bundle.baseObjects || {}).map(([id, obj]) => ({
        id,
        name: obj.name,
        summary: obj.summary,
        implementations: obj.implementations,
      })),
      aiHints: contract.aiHints || {},
      verifyCommand:
        role === 'consumer'
          ? `harness-spi explain ${channel} --range "^${resolvedContractVersion}" --json`
          : `harness-spi verify ${channel} ${cleanProviderId} --contract-version ${resolvedContractVersion} --json`,
      tckSummary: bundle.tckSummary,
    },
  };
}
