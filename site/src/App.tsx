import type { MouseEvent, ReactElement } from 'react';
import { useDocsRouter } from '@ryanhelms/docs';
import docsBundle from 'virtual:plugin-docs';
import siteConfig from '../plugin.site.json';
import { GuideSite, type GuideExtension, type GuideSiteProps } from './templates/GuideSite';
import type { PluginVersionMeta } from './types';
import { BoundaryLab } from './pages/BoundaryLab';

const lab = { label: 'Boundary lab', href: '/boundaries' };
function isLab(path: string): boolean {
  return path.replace(/\/+$/, '') === lab.href;
}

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
  const { pathname, navigate } = useDocsRouter();
  const inLab = isLab(pathname);

  // Each GuideSite manages its own navigation. Only switch shells when a
  // link crosses the lab boundary. Let the browser handle files and new tabs.
  function switchShell(event: MouseEvent<HTMLDivElement>): void {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey ||
        event.shiftKey || event.altKey || !(event.target instanceof Element)) return;
    const link = event.target.closest('a');
    if (!link || link.hasAttribute('download') || link.target || link.origin !== window.location.origin) return;
    const destination = link.pathname;
    if (isLab(destination) === inLab ||
        !(isLab(destination) || destination === '/' || /^\/docs(?:\/|$)/.test(destination))) return;
    event.preventDefault();
    event.stopPropagation();
    navigate(destination + link.search + link.hash);
  }

  return (
    <div onClickCapture={switchShell}>
      <GuideSite
        key={inLab ? 'lab' : 'guide'}
        config={config}
        meta={meta}
        docs={docs}
        extension={inLab ? extension : undefined}
        extraNavLinks={[lab]}
        extraFooterLinks={[lab, { label: 'Harness SPI reference', href: 'https://harness-spi.helms.ai/reference', external: true }]}
        heroExtraAction={{ ...lab, label: 'Trace a request' }}
        fleet={[]}
        {...options}
      />
    </div>
  );
}
