import type { HostList } from '@infrahub/infra';
import { queryOptions } from '@tanstack/react-query';
import { request } from '../../api.ts';

export const hostsQuery = queryOptions({
  queryKey: ['hosts'],
  gcTime: 0,
  queryFn: ({ signal }) => request<HostList>('/hosts', undefined, signal),
  networkMode: 'always',
  retry: false,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
});
