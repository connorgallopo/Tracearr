import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { FileDropzone } from './FileDropzone';

describe('FileDropzone', () => {
  it('opens the file picker from the keyboard', async () => {
    const user = userEvent.setup();
    const pick = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});
    render(<FileDropzone onFileSelect={vi.fn()} selectedFile={null} />);

    const dropzone = screen.getByRole('button', { name: /import\.dropzone\.dragOrClick/ });
    dropzone.focus();
    expect(dropzone).toHaveFocus();

    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(pick).toHaveBeenCalledTimes(2);
    pick.mockRestore();
  });

  it.each([
    ['type', new File(['x'], 'notes.txt')],
    ['size', new File(['too long'], 'backup.json')],
  ])('refuses a file by its %s and takes the same one again', async (reason, file) => {
    const user = userEvent.setup({ applyAccept: false });
    const onFileSelect = vi.fn();
    const onRejected = vi.fn();
    const { container } = render(
      <FileDropzone
        accept=".json"
        maxSize={4}
        onFileSelect={onFileSelect}
        onRejected={onRejected}
        selectedFile={null}
      />
    );
    const picker = container.querySelector<HTMLInputElement>('input[type="file"]')!;

    await user.upload(picker, file);
    await user.upload(picker, file);

    expect(onRejected.mock.calls).toEqual([[reason], [reason]]);
    expect(onFileSelect).not.toHaveBeenCalled();
  });

  it('keeps the focus through picking, uploading and removing a file', () => {
    const props = { onFileSelect: vi.fn() };
    const file = new File(['[]'], 'backup.json');
    const { rerender } = render(<FileDropzone {...props} selectedFile={null} />);
    screen.getByRole('button', { name: /dragOrClick/ }).focus();

    rerender(<FileDropzone {...props} selectedFile={file} uploadPercent={10} />);
    expect(screen.getByRole('button', { name: 'common:actions.cancel' })).toHaveFocus();
    rerender(<FileDropzone {...props} selectedFile={file} />);
    expect(screen.getByRole('button', { name: 'import.dropzone.removeFile' })).toHaveFocus();
    rerender(<FileDropzone {...props} selectedFile={null} />);
    expect(screen.getByRole('button', { name: /dragOrClick/ })).toHaveFocus();
  });
});
