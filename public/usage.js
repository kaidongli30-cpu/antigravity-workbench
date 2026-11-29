import { showQuery } from './query-results.js';

export function isUsageCommand(text) {
  return /^\/(?:usage|quota)(?:\s|$)/i.test(text.trimStart());
}

// Older menu and composer entry points share the same inline result.
export function showUsage(ctx) {
  return showQuery(ctx, 'usage');
}
