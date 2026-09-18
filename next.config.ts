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
      // Sprint detail folded into the Check tab. The old URL carried ?boardId=,
      // which the context bar spells ?board= — map it so shared links still land
      // on the right squad and sprint rather than on whatever was last selected.
      {
        source: '/analytics/sprint/:id',
        has: [{ type: 'query', key: 'boardId', value: '(?<board>.*)' }],
        destination: '/?board=:board&sprint=:id',
        permanent: true,
      },
      { source: '/analytics/sprint/:id', destination: '/?sprint=:id', permanent: true },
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
