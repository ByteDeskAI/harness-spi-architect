import { fireEvent, within } from '@testing-library/react';
import { expect, it } from 'vitest';

const swiftTarget = { name: 'Service', path: 'Modules/Backend' };
const manifest = { path: 'Package.swift', language: 'Swift', lines: 12, swiftPackage: 'Example' };
const source = { path: 'Modules/Backend/Handler.swift', language: 'Swift', lines: 1, swiftTarget };
const report = {
  files: [manifest, source, { path: 'Client.swift', language: 'Swift', lines: 2 },
    { path: 'pkg/main.go', language: 'Go', lines: 3 }],
  edges: [
    { from: manifest.path, to: 'Logging', line: 5, kind: 'external', swiftTarget },
    { from: source.path, to: 'Logging', line: 1, kind: 'external', swiftTarget },
    { from: 'Client.swift', to: swiftTarget.path, line: 2, kind: 'local' },
  ],
  languages: ['Go', 'Swift'], frameworks: [], warnings: [], truncated: false,
  cycles: [], recommendations: [], integrations: [], diagrams: { context: '', dependencies: '' },
} as const;

// Studio uses explicit Node TypeScript extensions and has its own tsconfig.
interface StudioMap { dependencyMap(snapshot: typeof report, selected?: string): HTMLElement }
const modules = import.meta.glob<StudioMap>('../../studio/map.ts', { eager: true });

it('navigates mixed Swift and Go reports by target name and preserves original source locations', ({ onTestFinished }) => {
  const mapModule = modules['../../studio/map.ts'];
  if (!mapModule) throw new Error('Studio map is missing');
  const region = mapModule.dependencyMap(report, swiftTarget.path);
  document.body.append(region);
  onTestFinished(() => region.remove());
  const map = within(region);
  const picker = map.getByRole('combobox', { name: /Swift target.*Go package/ });
  expect(picker).toHaveValue(swiftTarget.path);
  expect(map.getByText('Swift target')).toBeVisible();
  expect(map.getByText('Service')).toBeVisible();
  expect(map.getByText('external · Package.swift:5')).toBeVisible();
  expect(map.getByText('external · Modules/Backend/Handler.swift:1')).toBeVisible();
  expect(map.getByRole('button', { name: /Client.swift.*Line 2/ })).toBeVisible();

  fireEvent.click(map.getByText('Source files · 1'));
  fireEvent.click(map.getByRole('button', { name: /Handler.swift/ }));
  expect(picker).toHaveValue(source.path);
  fireEvent.click(map.getByRole('button', { name: /View dependencies and callers of Service/ }));
  expect(picker).toHaveValue(swiftTarget.path);
  fireEvent.change(picker, { target: { value: manifest.path } });
  expect(map.getByText('Swift package · Example')).toBeVisible();
  fireEvent.change(picker, { target: { value: 'pkg' } });
  expect(map.getByText('Go package')).toBeVisible();
  fireEvent.change(picker, { target: { value: 'pkg/main.go' } });
  expect(map.getByRole('button', { name: /View package imports and callers/ })).toBeVisible();

  const filter = map.getByRole('searchbox', { name: /path or target/ });
  fireEvent.input(filter, { target: { value: 'service' } });
  expect(picker).toHaveValue(swiftTarget.path);
  expect(map.getAllByRole('option')).toHaveLength(1);
  fireEvent.input(filter, { target: { value: 'missing' } });
  expect(picker).toBeDisabled();
  expect(map.getByText(/No matches/)).toBeVisible();
});
