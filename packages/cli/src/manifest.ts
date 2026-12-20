import type { Permissions } from './github.js';
// permissions: the role's access; the GitHub App is created asking for exactly these and nothing more.
export interface ManifestInput { owner: string; org?: string; name: string; description: string; permissions: Permissions }
export interface ManifestResult { appId: number; slug: string; pem: string; clientId: string }
export async function runManifestFlow(_input: ManifestInput): Promise<ManifestResult> {
  throw new Error('GitHub App manifest onboarding is not implemented yet. packages/onboard will provide it.');
}
