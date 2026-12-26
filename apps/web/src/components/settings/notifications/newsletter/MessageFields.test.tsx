import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { defaultFormState } from './newsletterForm';
import { MessageFields } from './MessageFields';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { item?: string }) => (values?.item ? `${key}:${values.item}` : key),
  }),
}));
vi.mock('@/hooks/queries', () => ({ useServers: () => ({ data: [] }) }));
vi.mock('@/components/ui/rich-text-field', () => Promise.reject(new TypeError('Failed to fetch')));

describe('MessageFields', () => {
  it('keeps the form and what was typed when the text editor cannot be fetched', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    function Editor() {
      const [state, setState] = useState(defaultFormState());
      return (
        <MessageFields
          state={state}
          onChange={(patch) => setState((current) => ({ ...current, ...patch }))}
          errors={{}}
          mode="create"
          touch={vi.fn()}
          touched={{}}
          richTextErrors={{}}
          onRichText={vi.fn()}
          fieldKey="new"
        />
      );
    }
    render(<Editor />);
    const subject = screen.getByLabelText('newsletters.editor.subject');
    await userEvent.clear(subject);
    await userEvent.type(subject, 'News');

    for (const field of ['intro', 'outro']) {
      expect(
        await screen.findByText(`common:errors.failedToLoad:newsletters.editor.${field}`)
      ).toBeInTheDocument();
    }
    expect(screen.getAllByRole('button', { name: 'common:actions.tryAgain' })).toHaveLength(2);
    expect(subject).toHaveValue('News');
  });
});
