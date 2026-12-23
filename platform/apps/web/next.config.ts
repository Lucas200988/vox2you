import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  transpilePackages: ['@vox/shared'],
  output: 'standalone',
  reactStrictMode: true,
  experimental: {
    // the API takes files up to 25 MB; the default (10 MB) would cut an upload short without an error
    proxyClientMaxBodySize: '32mb',
  },
}

export default nextConfig
