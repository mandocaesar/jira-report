import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'secure.gravatar.com',
      },
      {
        protocol: 'https',
        hostname: 'avatar-management--avatars.us-west-2.prod.public.atl-paas.net',
      },
    ],
  },
  async redirects() {
    return [
      // Retired routes. The pages behind /metrics, /sprint-performance and
      // /planning/velocity were deleted in the UI consolidation — these keep old
      // bookmarks working. Point straight at the live destination: never chain
      // one permanent redirect into another.
      { source: '/squads', destination: '/analytics', permanent: true },
      { source: '/squads/:id', destination: '/organisation/squads/:id', permanent: true },
      { source: '/metrics/squad/:id', destination: '/organisation/squads/:id', permanent: true },
      { source: '/settings/leave', destination: '/planning/capacity', permanent: true },
      { source: '/settings/team', destination: '/organisation/squads', permanent: true },
      { source: '/reports/team', destination: '/organisation/squads', permanent: true },
      { source: '/sprint-performance', destination: '/analytics', permanent: true },
      { source: '/planning/velocity', destination: '/analytics', permanent: true },
      { source: '/metrics', destination: '/analytics', permanent: true },
      { source: '/settings/title-days', destination: '/settings/holidays', permanent: true },
      { source: '/organisation/leaves', destination: '/planning/capacity', permanent: true },
    ];
  },
};

export default nextConfig;
