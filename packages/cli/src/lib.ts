// Library entry for @botbadge/cli: the same functions the botbadge command uses.
export { localStore, type StoreClient } from './client.js';
export { runBot, verifyCommit, formatTrailers, readLog, resolveRepo, summarizeAudit } from './run.js';
export type { CostTier, Provenance, RequesterKind, ReviewVerdict } from './run.js';
export { ROLES, appName, role, normalize } from './naming.js';
export { generateBadge } from './badge.js';
export { runDoctor, formatDoctorReport } from './doctor.js';
export { fetchReport, formatCards } from './report.js';
export { main } from './index.js';
export type { GitHubAppInfo } from './github.js';
