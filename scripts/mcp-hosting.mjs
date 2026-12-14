// Hosting routes for the Claude connector (functions/mcp.ts). They're added to the generated deploy config only
// while ENABLE_MCP_CONNECTOR is on, so Hosting never points at the mcp function before it's deployed.
export const CONNECTOR_ROUTES = [
  '/mcp', '/mcp/**',
  '/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server',
];

export function addConnectorRewrites(hosting) {
  const routes = CONNECTOR_ROUTES.map(source => ({ source, function: { functionId: 'mcp', region: 'us-east1' } }));
  const catchAll = hosting.rewrites.findIndex(rule => rule.source === '**');
  hosting.rewrites.splice(catchAll === -1 ? hosting.rewrites.length : catchAll, 0, ...routes);
  return hosting;
}
