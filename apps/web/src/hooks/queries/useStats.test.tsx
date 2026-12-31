import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { api } from '@/lib/api';
import type { DeviceCell } from '@/lib/deviceStats';
import { useFormatDevices } from './useStats';

const formatDevices = vi.spyOn(api.stats, 'formatDevices');

const RANGE = { period: 'month' } as const;
const SERVERS = ['server-1', 'server-2'];
const ROKU: DeviceCell = { device: 'Roku', codec: 'HEVC', rawCodecs: ['HEVC'] };
const TVOS: DeviceCell = { device: 'tvOS', codec: 'HEVC', rawCodecs: ['HEVC'] };

function renderCell(initialProps: DeviceCell | null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderHook((cell: DeviceCell | null) => useFormatDevices(cell, RANGE, SERVERS), {
    initialProps,
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}

describe('useFormatDevices', () => {
  beforeEach(() => {
    formatDevices.mockReset();
  });

  it("asks for no devices without a cell, and never shows another cell's", async () => {
    const roku = { data: [] };
    formatDevices.mockResolvedValueOnce(roku);
    formatDevices.mockImplementationOnce(() => new Promise(() => undefined));

    const { result, rerender } = renderCell(null);
    expect(result.current.isLoading).toBe(false);
    expect(formatDevices).not.toHaveBeenCalled();

    rerender(ROKU);
    await waitFor(() => expect(result.current.data).toEqual(roku));
    expect(formatDevices).toHaveBeenCalledExactlyOnceWith(ROKU, RANGE, SERVERS);

    rerender(TVOS);
    expect(result.current.data).toBeUndefined();
    expect(result.current.isLoading).toBe(true);
  });
});
