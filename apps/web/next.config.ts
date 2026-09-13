import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // Workspace paketleri TypeScript kaynağını doğrudan export eder (JIT paket); Next derler.
  // `@orbit/contracts` ve `@orbit/ui` paket olunca buraya eklenir.
  transpilePackages: [],
};

export default nextConfig;
