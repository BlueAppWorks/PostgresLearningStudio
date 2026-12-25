import type { NextConfig } from "next";

const root = process.cwd();

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // App Runtime keeps only the build output, not node_modules: build a standalone server.
  // scripts/prepare-standalone.mjs (postbuild) copies static assets and sql/ next to it.
  output: "standalone",
  serverExternalPackages: ["pg"],
  outputFileTracingRoot: root,
  turbopack: { root },
};

export default nextConfig;
