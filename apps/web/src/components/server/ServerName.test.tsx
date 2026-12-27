import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ServerName } from './ServerName';

const LONG = 'Familie Oberhuber Heimserver Keller Synology DS1821+ Nr. 5';

describe('ServerName', () => {
  it('prints the whole name in a row, however long', () => {
    render(<ServerName server={{ name: LONG, color: '#D89012' }} />);
    expect(screen.getByText(LONG)).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('leaves a label that needs no shortening as plain text', () => {
    render(<ServerName label server={{ name: 'Basement', color: null }} />);
    expect(screen.getByText('Basement')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('opens the name and not the card it is on', async () => {
    const openCard = vi.fn();
    render(
      // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
      <div onClick={openCard}>
        <ServerName label server={{ name: LONG, color: null }} />
      </div>
    );

    await userEvent.click(screen.getByRole('button', { name: LONG }));
    await userEvent.click(screen.getByText(LONG));

    expect(openCard).not.toHaveBeenCalled();
  });

  it.each(['Familienserver Wohnzimmer Österreich', 'Grandma and Grandpa in the living room'])(
    'keeps every space of %s where there is room for the whole name',
    (name) => {
      render(<ServerName label server={{ name, color: null }} />);
      const parts = [...screen.getByRole('button').querySelectorAll('.whitespace-pre')];
      expect(parts.map((part) => part.textContent).join('')).toBe(name);
    }
  );

  it('shortens a long label in the middle and opens the full name by key and by tap', async () => {
    const user = userEvent.setup();
    render(<ServerName label server={{ name: LONG, color: '#D89012' }} />);

    const label = screen.getByRole('button', { name: LONG });
    expect(label).toHaveAttribute('title', LONG);
    expect(screen.getByText(/Nr\. 5$/)).not.toHaveClass('truncate');
    expect(screen.queryByText(LONG)).not.toBeInTheDocument();

    await user.tab();
    expect(label).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(screen.getByText(LONG)).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByText(LONG)).not.toBeInTheDocument();
    expect(label).toHaveFocus();

    await user.pointer({ keys: '[TouchA]', target: label });
    expect(screen.getByText(LONG)).toBeInTheDocument();
  });
});
