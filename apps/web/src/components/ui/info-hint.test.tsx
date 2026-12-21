import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { InfoHint } from './info-hint';

describe('InfoHint', () => {
  it('is a button named by its label that shows nothing until asked', () => {
    render(<InfoHint text="How the figure is built" label="More information" />);

    expect(screen.getByRole('button', { name: 'More information' })).toBeInTheDocument();
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('shows its text on hover', async () => {
    render(<InfoHint text="How the figure is built" label="More information" />);

    await userEvent.hover(screen.getByRole('button', { name: 'More information' }));

    expect(await screen.findByRole('tooltip')).toHaveTextContent('How the figure is built');
  });

  it('shows its text on keyboard focus', async () => {
    render(<InfoHint text="How the figure is built" label="More information" />);

    await userEvent.tab();

    expect(screen.getByRole('button', { name: 'More information' })).toHaveFocus();
    expect(await screen.findByRole('tooltip')).toHaveTextContent('How the figure is built');
  });
});
