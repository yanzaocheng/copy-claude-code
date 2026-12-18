// The local web console's API (see server.js): each route is [method, pattern, handler(req, params, body, url)]
// answering with a value (sent as JSON) or {raw: {type, data, name?}} for a file, or throwing httpError.

export { useHost, subscribeWorkspace, notifyWorkspace, publishTaskFinish } from './routes/ctx.js';
import { sessionRoutes } from './routes/sessions.js';
import { providerRoutes } from './routes/providers.js';
import { promptRoutes } from './routes/prompts.js';
import { extensionRoutes } from './routes/extensions.js';

export const routes = [
  ...sessionRoutes,
  ...providerRoutes,
  ...promptRoutes,
  ...extensionRoutes,
];
