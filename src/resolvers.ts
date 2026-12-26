import { proxyKeys } from './proxy-keys';
import type { Resolver } from './types';

// Tried in order. Add a resolver here to accept another kind of credential.
export const resolvers: Resolver[] = [proxyKeys];
