import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from './App';

describe('Boundary lab', () => {
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, '', '/');
  });

  it('opens from the landing page and explains the difference between external and internal dispatch', () => {
    window.history.replaceState(null, '', '/');
    render(<App />);
    expect(screen.getByRole('link', { name: 'Trace a request' })).toHaveAttribute('href', '/boundaries');
    const link = screen.getAllByRole('link', { name: 'Boundary lab' })[0];
    if (!link) throw new Error('Missing lab navigation');
    fireEvent.click(link);
    expect(screen.getByRole('heading', { name: 'External provider' })).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Isolated transport available'));
    expect(screen.getByRole('status')).toHaveTextContent('ISOLATION_REQUIRED');
    fireEvent.click(screen.getByRole('radio', { name: /Internal/ }));
    expect(screen.getByRole('heading', { name: 'Internal provider' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('COMPLETE');
    expect(screen.queryByLabelText('Isolated transport available')).not.toBeInTheDocument();
  });

  it('stops after the first failed check and can return to the guide', async () => {
    window.history.replaceState(null, '', '/boundaries');
    render(<App />);
    fireEvent.click(screen.getByLabelText('Quote matches the output schema'));
    expect(screen.getByRole('status')).toHaveTextContent('INVALID_OUTPUT');
    fireEvent.click(screen.getByLabelText('Request guard allows the call'));
    expect(screen.getByRole('status')).toHaveTextContent('GUARD_DENIED');
    expect(screen.getAllByText('Skipped')).toHaveLength(3);
    fireEvent.click(screen.getByRole('link', { name: 'Map your codebase' }));
    expect(window.location.pathname).toBe('/docs/getting-started/analysis');
    expect(await screen.findByRole('heading', { level: 1, name: /Map a codebase/ })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'External provider' })).not.toBeInTheDocument();
  });

  it('restores the correct shell on history navigation', () => {
    render(<App />);
    fireEvent.click(screen.getByRole('link', { name: 'Trace a request' }));
    expect(screen.getByRole('heading', { name: 'External provider' })).toBeInTheDocument();
    window.history.replaceState(null, '', '/');
    fireEvent.popState(window);
    expect(screen.getByRole('link', { name: 'Trace a request' })).toBeInTheDocument();
    window.history.replaceState(null, '', '/boundaries/');
    fireEvent.popState(window);
    expect(screen.getByRole('heading', { name: 'External provider' })).toBeInTheDocument();
  });
});
