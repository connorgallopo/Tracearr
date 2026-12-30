import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { File as FileIcon, Upload, X } from 'lucide-react';
import { Button } from '../ui/button';
import { Progress } from '../ui/progress';
import { formatBytes, formatPercent } from '@/lib/formatters';
import { cn } from '@/lib/utils';

interface FileDropzoneProps {
  accept?: string;
  maxSize?: number; // in bytes
  onFileSelect: (file: File | null) => void;
  /** The picked file is of a type `accept` leaves out, or over `maxSize`; it was not selected */
  onRejected?: (reason: 'type' | 'size') => void;
  selectedFile: File | null;
  /** Percent of the selected file sent, while it is being uploaded */
  uploadPercent?: number | null;
  disabled?: boolean;
  error?: string | null;
}

export function FileDropzone({
  accept = '.json',
  maxSize = 100 * 1024 * 1024, // 100MB default
  onFileSelect,
  onRejected,
  selectedFile,
  uploadPercent = null,
  disabled = false,
  error,
}: FileDropzoneProps) {
  const { t } = useTranslation(['settings', 'common']);
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  // Picking and removing a file swap one button for the other, and the focus went with the old one
  const hasFile = selectedFile !== null;
  const hadFile = useRef(hasFile);
  useLayoutEffect(() => {
    if (hadFile.current === hasFile) return;
    hadFile.current = hasFile;
    if (document.activeElement === document.body) {
      buttonRef.current?.focus({ preventScroll: true });
    }
  }, [hasFile]);

  const handleDragOver = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      if (!disabled) {
        setIsDragging(true);
      }
    },
    [disabled]
  );

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
  }, []);

  const validateAndSelect = useCallback(
    (file: File) => {
      // Validate extension
      const extensions = accept.split(',').map((ext) => ext.trim().toLowerCase());
      const fileExt = `.${file.name.split('.').pop()?.toLowerCase()}`;

      if (!extensions.includes(fileExt) && !extensions.includes('*')) {
        onRejected?.('type');
        return;
      }

      // Validate size
      if (file.size > maxSize) {
        onRejected?.('size');
        return;
      }

      onFileSelect(file);
    },
    [accept, maxSize, onFileSelect, onRejected]
  );

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setIsDragging(false);

      if (disabled) return;

      const file = e.dataTransfer.files[0];
      if (file) {
        validateAndSelect(file);
      }
    },
    [disabled, validateAndSelect]
  );

  const handleFileChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      // Left in place, picking the same file again would not count as a change
      e.target.value = '';
      if (file) {
        validateAndSelect(file);
      }
    },
    [validateAndSelect]
  );

  const handleClick = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  return (
    <div className="space-y-2">
      <input
        ref={fileInputRef}
        type="file"
        accept={accept}
        onChange={handleFileChange}
        className="hidden"
        disabled={disabled}
      />

      {!selectedFile ? (
        <button
          ref={buttonRef}
          type="button"
          onClick={handleClick}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          disabled={disabled}
          className={cn(
            'focus-visible:border-ring focus-visible:ring-ring/(--ring-alpha) flex w-full cursor-pointer flex-col items-center justify-center gap-3 rounded-lg border-2 border-dashed p-8 transition-colors outline-none focus-visible:ring-[3px]',
            isDragging && 'border-primary bg-primary/5',
            !isDragging &&
              'border-muted-foreground/25 hover:border-muted-foreground/50 hover:bg-muted/50',
            disabled && 'cursor-not-allowed opacity-50',
            error && 'border-destructive'
          )}
        >
          <span className={cn('rounded-full p-3', isDragging ? 'bg-primary/10' : 'bg-muted')}>
            <Upload
              className={cn('h-6 w-6', isDragging ? 'text-primary' : 'text-muted-foreground')}
            />
          </span>
          <span className="text-center">
            <span className="block font-medium">
              {isDragging ? t('import.dropzone.dropHere') : t('import.dropzone.dragOrClick')}
            </span>
            <span className="text-muted-foreground mt-1 block text-sm">
              {t('import.dropzone.limit', {
                accept: accept.split(',').join(', '),
                size: formatBytes(maxSize),
              })}
            </span>
          </span>
        </button>
      ) : (
        <div className="bg-muted/30 flex items-center gap-3 rounded-lg border p-3">
          <div className="bg-primary/10 rounded-lg p-2">
            <FileIcon className="text-primary h-5 w-5" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="truncate font-medium">{selectedFile.name}</p>
            {uploadPercent === null ? (
              <p className="text-muted-foreground text-sm">{formatBytes(selectedFile.size)}</p>
            ) : (
              <div className="mt-2 flex items-center gap-3">
                <Progress
                  value={uploadPercent}
                  aria-valuenow={uploadPercent}
                  aria-label={t('import.uploadingBackup')}
                />
                <span className="text-muted-foreground w-10 shrink-0 text-right text-sm tabular-nums">
                  {formatPercent(uploadPercent, 0)}
                </span>
              </div>
            )}
          </div>
          {uploadPercent === null ? (
            <Button
              ref={buttonRef}
              variant="ghost"
              size="icon"
              onClick={() => onFileSelect(null)}
              disabled={disabled}
              className="shrink-0 max-md:size-11"
            >
              <X className="h-4 w-4" />
              <span className="sr-only">{t('import.dropzone.removeFile')}</span>
            </Button>
          ) : (
            <Button
              ref={buttonRef}
              variant="outline"
              size="sm"
              onClick={() => onFileSelect(null)}
              className="shrink-0 max-md:h-11"
            >
              {t('common:actions.cancel')}
            </Button>
          )}
        </div>
      )}

      {error && (
        <p role="alert" className="text-destructive text-sm">
          {error}
        </p>
      )}
    </div>
  );
}
