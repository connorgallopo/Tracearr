import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Map as MapIcon } from 'lucide-react';
import type { MapDetail, MapDetailStatus, MapDownloadError } from '@tracearr/shared';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { SaveStatusIndicator } from '@/components/ui/autosave-field';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Field, FieldDescription, FieldError, FieldLabel, FieldTitle } from '@/components/ui/field';
import { Progress } from '@/components/ui/progress';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { useMapDetailStatus, useRetryMapDownload, useSettings } from '@/hooks/queries';
import { useDebouncedSave } from '@/hooks/useDebouncedSave';
import { safeFormatDistanceToNow } from '@/lib/dateFormat';
import { formatBytes } from '@/lib/formatters';

const DETAILS: MapDetail[] = ['standard', 'full'];

const mb = (bytes: number) => formatBytes(bytes, 0);

function DownloadFailure({
  error,
  nextAttemptAt,
  dailyLimitReached,
}: Pick<MapDetailStatus, 'nextAttemptAt' | 'dailyLimitReached'> & { error: MapDownloadError }) {
  const { t } = useTranslation(['settings', 'common']);
  const retry = useRetryMapDownload();
  const values = {
    ...(error.code === 'refused' && { status: error.httpStatus }),
    ...(error.code === 'no_space' && { size: formatBytes(error.neededBytes) }),
  };

  return (
    <Alert variant="warning">
      <AlertTriangle />
      <AlertTitle>{t('general.mapDetail.failed')}</AlertTitle>
      <AlertDescription>
        <p>{t(`general.mapDetail.error.${error.code}`, values)}</p>
        <p>
          {nextAttemptAt
            ? t(dailyLimitReached ? 'general.mapDetail.dailyLimit' : 'general.mapDetail.nextTry', {
                when: safeFormatDistanceToNow(nextAttemptAt),
              })
            : t('general.mapDetail.standardStays')}
        </p>
        <Button
          variant="outline"
          size="sm"
          className="mt-2"
          disabled={retry.isPending}
          onClick={() => retry.mutate()}
        >
          {t('common:actions.retry')}
        </Button>
      </AlertDescription>
    </Alert>
  );
}

function DownloadState({ status }: { status: MapDetailStatus }) {
  const { t } = useTranslation('settings');
  const { downloading, error, receivedBytes, sizes } = status;

  if (downloading) {
    const percent = Math.floor((receivedBytes / sizes.full) * 100);
    return (
      <div className="space-y-2">
        <Progress
          value={percent}
          aria-valuenow={percent}
          aria-label={t('general.mapDetail.title')}
        />
        <p className="text-muted-foreground text-sm tabular-nums">
          {t('general.mapDetail.progress', { received: mb(receivedBytes), total: mb(sizes.full) })}
        </p>
      </div>
    );
  }
  if (error) return <DownloadFailure {...status} error={error} />;
  return <p className="text-muted-foreground text-sm">{t('general.mapDetail.starting')}</p>;
}

/** The map in the image, or the finer one the server downloads into the image cache. */
export function MapDetailCard() {
  const { t } = useTranslation(['settings', 'common']);
  const { data: settings } = useSettings();
  const field = useDebouncedSave('mapDetail', settings?.mapDetail, { delay: 0 });
  const { data: status } = useMapDetailStatus(settings?.mapDetail);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const custom = status?.inUse === 'custom';
  const hasFile = status && (status.inUse === 'full' || status.downloading || status.receivedBytes);

  const choose = (detail: MapDetail) => {
    if (detail === 'standard' && hasFile) setConfirmDelete(true);
    else field.setValue(detail);
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <MapIcon className="h-5 w-5" />
          {t('general.mapDetail.title')}
          <SaveStatusIndicator status={field.status} className="ml-auto font-normal" />
        </CardTitle>
        <CardDescription>{t('general.mapDetail.description')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <RadioGroup
          value={field.value ?? ''}
          onValueChange={(value) => choose(value as MapDetail)}
          disabled={!status || custom}
          aria-label={t('general.mapDetail.title')}
          className="sm:grid-cols-2"
        >
          {DETAILS.map((detail) => (
            <FieldLabel key={detail} htmlFor={`map-detail-${detail}`} className="cursor-pointer">
              <Field orientation="horizontal">
                <div className="flex-1 space-y-1">
                  <FieldTitle>
                    {t(`general.mapDetail.${detail}`)}
                    {status && (
                      <span className="text-muted-foreground font-normal tabular-nums">
                        {mb(status.sizes[detail])}
                      </span>
                    )}
                    {status?.inUse === detail && (
                      <span className="text-success font-normal">
                        {t('general.mapDetail.inUse')}
                      </span>
                    )}
                  </FieldTitle>
                  <FieldDescription>{t(`general.mapDetail.${detail}Desc`)}</FieldDescription>
                </div>
                <RadioGroupItem
                  value={detail}
                  id={`map-detail-${detail}`}
                  // Radix chooses what an arrow key moves to, and a choice here loads or deletes a
                  // file. This leaves the choosing to the space bar.
                  onFocus={(event) => event.preventDefault()}
                />
              </Field>
            </FieldLabel>
          ))}
        </RadioGroup>
        {field.errorMessage && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <FieldError>{field.errorMessage}</FieldError>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" onClick={field.retry}>
                {t('common:actions.retry')}
              </Button>
              <Button variant="ghost" size="sm" onClick={field.reset}>
                {t('common:actions.reset')}
              </Button>
            </div>
          </div>
        )}
        {custom && <p className="text-muted-foreground text-sm">{t('general.mapDetail.custom')}</p>}
        {status && !custom && settings?.mapDetail === 'full' && status.inUse !== 'full' && (
          <DownloadState status={status} />
        )}
      </CardContent>
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={t('general.mapDetail.deleteTitle')}
        description={t('general.mapDetail.deleteDescription', {
          size: mb(status?.sizes.full ?? 0),
        })}
        confirmLabel={t('common:actions.delete')}
        cancelLabel={t('common:actions.cancel')}
        onConfirm={() => field.setValue('standard')}
        restoreFocus
      />
    </Card>
  );
}
