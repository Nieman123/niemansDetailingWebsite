"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.requestSiteRebuild = requestSiteRebuild;
const appointment_secrets_1 = require("./appointment-secrets");
async function requestSiteRebuild() {
    const config = await (0, appointment_secrets_1.integrationConfig)("APPOINTMENT_SITE_REBUILD_CONFIG").catch(() => null);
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
        if (response.status === 204)
            return { result: "started" };
        const body = await response.text().catch(() => "");
        return { result: "failed", detail: `GitHub ${response.status} ${body.slice(0, 200)}` };
    }
    catch (error) {
        return { result: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
}
