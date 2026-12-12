import { useState, type ReactElement } from 'react';
import { Checkbox, LinkButton, RadioGroup, Surface } from '@ryanhelms/ui';
import { RequestTrace, type Scenario } from '../organisms/RequestTrace';
import '../styles/boundary-lab.css';

const initial: Scenario = { external: true, transport: true, allowed: true, valid: true };

export function BoundaryLab(): ReactElement {
  const [scenario, setScenario] = useState<Scenario>(initial);
  const update = (change: Partial<Scenario>): void => setScenario(current => ({ ...current, ...change }));
  return (
    <article className="boundary-lab">
      <p className="lab-label">Boundary lab · Simulated request</p>
      <h1>Trace a price quote through the kernel</h1>
      <p className="lab-intro">
        A checkout service requests a quote. Switch providers or change a check to see where the call stops.
        This example runs in your browser and sends no requests to a provider.
      </p>
      <div className="lab-layout">
        <Surface as="section" aria-labelledby="settings-title" className="lab-settings">
          <h2 id="settings-title">Request settings</h2>
          <RadioGroup
            label="Provider boundary"
            value={scenario.external ? 'external' : 'internal'}
            onChange={value => update({ external: value === 'external' })}
            options={[
              { value: 'internal', label: 'Internal', description: 'Call a trusted provider in the same process.' },
              { value: 'external', label: 'External', description: 'Require an isolated transport supplied by the host.' },
            ]}
          />
          {scenario.external && (
            <Checkbox
              label="Isolated transport available"
              checked={scenario.transport}
              onChange={transport => update({ transport })}
            />
          )}
          <Checkbox label="Request guard allows the call" checked={scenario.allowed} onChange={allowed => update({ allowed })} />
          <Checkbox label="Quote matches the output schema" checked={scenario.valid} onChange={valid => update({ valid })} />
        </Surface>
        <RequestTrace {...scenario} />
      </div>
      <aside className="lab-note">
        <p>
          <strong>What the host supplies.</strong> The host authenticates the caller, wires validators, guards and redactors,
          and enforces process or network isolation for external code. The kernel checks that an isolated transport is wired.
          It cannot attest to the sandbox behind it.
        </p>
        <LinkButton href="/docs/getting-started/analysis" tone="brand" variant="primary">Map your codebase</LinkButton>
      </aside>
    </article>
  );
}
