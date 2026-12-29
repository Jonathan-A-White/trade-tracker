import { useLiveQuery } from "dexie-react-hooks";

/**
 * One row by its id, live: undefined while it is being read, null when there is
 * no such row. Dexie's get gives undefined for a row that is not there, which is
 * also useLiveQuery's "not answered yet", so the two are told apart here.
 */
export function useRow<T>(read: (id: string) => PromiseLike<T | undefined>, id: string | undefined): T | null | undefined {
  return useLiveQuery(async () => (id ? await read(id) : undefined) ?? null, [id]);
}
