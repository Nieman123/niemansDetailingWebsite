import { integrationConfig } from "./appointment-secrets";

// Publishing site copy or a blog post starts a GitHub Actions run that writes the published text into the pages
// and redeploys Hosting, so crawlers that don't run scripts see it within a few minutes.
// APPOINTMENT_SITE_REBUILD_CONFIG holds a fine-grained GitHub token with Actions: Read and write on
// this repository only, plus the workflow and branch to run (production: build-blog-manual.yaml on
// main; staging: deploy-staging.yaml on staging).
type RebuildConfig = { token: string; repo: string; workflow: string; ref: string };
export type RebuildResult = "started" | "not_configured" | "failed";

export async function requestSiteRebuild(): Promise<{ result: RebuildResult; detail?: string }> {
  const config = await integrationConfig<RebuildConfig>("APPOINTMENT_SITE_REBUILD_CONFIG").catch(() => null);
  if (!config?.token || !/^[\w.-]+\/[\w.-]+$/.test(config.repo ?? "") || !/^[\w.-]+\.ya?ml$/.test(config.workflow ?? "") || !config.ref) {
    return { result: "not_configured" };
  }
  try {
    const response = await fetch(`https://api.github.com/repos/${config.repo}/actions/workflows/${config.workflow}/dispatches`, {
      method: "POST", signal: AbortSignal.timeout(8000),
      headers: {
        Authorization: `Bearer ${config.token}`, Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "detailing-site-rebuild", "Content-Type": "application/json",
      },
      body: JSON.stringify({ ref: config.ref }),
    });
    if (response.status === 204) return { result: "started" };
    const body = await response.text().catch(() => "");
    return { result: "failed", detail: `GitHub ${response.status} ${body.slice(0, 200)}` };
  } catch (error) {
    return { result: "failed", detail: error instanceof Error ? error.message : String(error) };
  }
}
