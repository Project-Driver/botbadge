export interface ManifestInput { owner: string; org?: string; name: string }
export interface ManifestResult { appId: number; slug: string; pem: string; clientId: string }
export async function runManifestFlow(_input: ManifestInput): Promise<ManifestResult> {
  throw new Error('GitHub App manifest onboarding is not implemented yet. packages/onboard will provide it.');
}
