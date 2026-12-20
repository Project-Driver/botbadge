import { openStore, type Request } from './store.js';

/** How commands reach the badge store; tests pass their own. */
export type StoreClient = <T>(request: Request) => Promise<T>;
let opened: ReturnType<typeof openStore> | undefined;
export const localStore: StoreClient = async <T>(request: Request): Promise<T> => {
  opened ??= openStore();
  return await opened.handle(request) as T;
};
