/** What a list endpoint of listQuery.ts answers with, for code that has no use for zod. */

export interface ListMeta {
  page: number;
  pageSize: number;
  total: number;
}

export interface ListResponse<T> {
  data: T[];
  meta: ListMeta;
}

/** Page count is derived from meta, never sent over the wire. */
export function listPageCount(meta: Pick<ListMeta, 'pageSize' | 'total'>): number {
  return meta.pageSize > 0 ? Math.ceil(meta.total / meta.pageSize) : 0;
}
