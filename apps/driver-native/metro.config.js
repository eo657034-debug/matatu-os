// Metro must watch the monorepo root so workspace packages (@matatu/api-client,
// @matatu/shared-types) resolve, and it must follow pnpm's symlinked store layout.
const path = require("node:path");
const fs = require("node:fs");
const { getDefaultConfig } = require("expo/metro-config");

const projectRoot = __dirname;
const workspaceRoot = path.resolve(projectRoot, "../..");

const config = getDefaultConfig(projectRoot);

config.watchFolders = [workspaceRoot];
config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, "node_modules"),
  path.resolve(workspaceRoot, "node_modules")
];
// pnpm places real packages outside node_modules (inside .pnpm), so symlinks must be followed.
config.resolver.disableHierarchicalLookup = false;
config.resolver.unstable_enableSymlinks = true;

// Workspace packages ship compiled ESM to dist/; point Metro at the build output.
config.resolver.extraNodeModules = {
  "@matatu/api-client": path.resolve(workspaceRoot, "packages/api-client/dist"),
  "@matatu/shared-types": path.resolve(workspaceRoot, "packages/shared-types/dist")
};

module.exports = config;

// Guard: fail loudly if the shared packages have not been built yet.
for (const pkg of ["api-client", "shared-types"]) {
  const dist = path.resolve(workspaceRoot, "packages", pkg, "dist", "index.js");
  if (!fs.existsSync(dist)) {
    console.warn(
      `[matatu] packages/${pkg}/dist is missing. Run: corepack pnpm --filter @matatu/${pkg} build`
    );
  }
}
