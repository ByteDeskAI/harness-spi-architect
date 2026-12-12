import type { ReactElement } from 'react';
import docsBundle from 'virtual:plugin-docs';
import siteConfig from '../plugin.site.json';
import { GuideSite, type GuideExtension, type GuideSiteProps } from './templates/GuideSite';
import type { PluginVersionMeta } from './types';
import { BoundaryLab } from './pages/BoundaryLab';

const lab = { label: 'Boundary lab', href: '/boundaries' };
const extension: GuideExtension = {
  navigation: [lab],
  entries: [{ title: lab.label, href: lab.href, detail: 'Trace requests through the internal and external kernel.' }],
  renderPage: () => <BoundaryLab />,
};

const FALLBACK_META: PluginVersionMeta = {
  name: siteConfig.name,
  version: siteConfig.version,
  tag: `v${siteConfig.version}`,
  commit: 'dev',
  builtAt: '2026-12-10T00:00:00Z',
  marketplace: siteConfig.marketplace,
  source: 'plugin.site.json',
};

export type AppProps = Partial<GuideSiteProps>;

export function App({
  config = siteConfig,
  meta = typeof __PLUGIN_META__ !== 'undefined' ? __PLUGIN_META__ : FALLBACK_META,
  docs = docsBundle,
  ...options
}: AppProps = {}): ReactElement {
  return (
    <GuideSite
      config={config}
      meta={meta}
      docs={docs}
      extension={path => path === lab.href ? extension : undefined}
      extraNavLinks={[lab]}
      extraFooterLinks={[lab, { label: 'Harness SPI reference', href: 'https://harness-spi.helms.ai/reference', external: true }]}
      heroExtraAction={{ ...lab, label: 'Trace a request' }}
      fleet={[]}
      {...options}
    />
  );
}
