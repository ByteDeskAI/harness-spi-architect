import type { ReactElement } from 'react';
import { Surface } from '@ryanhelms/ui';

export interface Scenario {
  readonly external: boolean;
  readonly transport: boolean;
  readonly allowed: boolean;
  readonly valid: boolean;
}

interface Checkpoint {
  readonly title: string;
  readonly detail: string;
  readonly error?: string;
}

function checkpoints({ external, transport, allowed, valid }: Scenario): readonly Checkpoint[] {
  return [
    external && !transport
      ? { title: 'Check wiring', error: 'ISOLATION_REQUIRED', detail: 'Missing isolated transport. The kernel cannot fall back to an internal provider.' }
      : { title: 'Authorize checkout', detail: 'Match the caller, contract, operation and provider against the policy.' },
    allowed
      ? { title: 'Protect the request', detail: 'Validate the input, evaluate the guard and redact the payload.' }
      : { title: 'Protect the request', error: 'GUARD_DENIED', detail: 'The guard denies this request before the provider can run.' },
    external
      ? { title: 'External provider', detail: 'Send the validated request through the host’s isolated transport.' }
      : { title: 'Internal provider', detail: 'Call the trusted quote function directly in this process.' },
    valid
      ? { title: 'Protect the response', detail: 'Validate the quote, apply response policy and check redacted output again.' }
      : { title: 'Protect the response', error: 'INVALID_OUTPUT', detail: 'The provider ran, but its quote failed validation. Checkout receives an error.' },
    { title: 'Return the quote', detail: 'Checkout receives the validated response.' },
  ];
}

export function RequestTrace(scenario: Scenario): ReactElement {
  const stages = checkpoints(scenario);
  const failed = stages.findIndex(stage => stage.error);
  const outcome = stages[failed];
  return (
    <Surface as="section" aria-labelledby="trace-title" className="lab-trace">
      <div className="lab-status">
        <h2 id="trace-title">Request path</h2>
        <div role="status" aria-atomic="true" data-blocked={Boolean(outcome)}>
          <code>{outcome?.error ?? 'COMPLETE'}</code>
          <span className="lab-sr">{outcome?.detail ?? 'Checkout receives the quote.'}</span>
        </div>
      </div>
      <ol>
        {stages.map((stage, index) => {
          const blocked = failed === index;
          const skipped = failed !== -1 && index > failed;
          return (
            <li key={index} data-state={skipped ? 'skipped' : blocked ? 'blocked' : 'passed'}>
              <span className="lab-station" aria-hidden="true">{blocked ? '×' : skipped ? '–' : index + 1}</span>
              <div>
                <h3>{stage.title}</h3>
                <p>{skipped ? 'Skipped' : stage.detail}</p>
              </div>
            </li>
          );
        })}
      </ol>
    </Surface>
  );
}
