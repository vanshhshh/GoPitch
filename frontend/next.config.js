/** @type {import('next').NextConfig} */
// Optional subdomain for the internal Team Voice tool. Requests on this host (only) map onto
// /internal/team/*; the public site is unaffected. Works without it at /internal/team.
const TEAM_HOST = process.env.TEAMVOICE_HOST || "team.gopitch.in";

const nextConfig = {
  async rewrites() {
    const onTeamHost = [{ type: "host", value: TEAM_HOST }];
    return {
      beforeFiles: [
        { source: "/", has: onTeamHost, destination: "/internal/team" },
        { source: "/:path((?!internal/|_next/|login|favicon\\.ico).+)", has: onTeamHost, destination: "/internal/team/:path" },
      ],
    };
  },
  // Old routes from before the workspace redesign keep working.
  async redirects() {
    return [
      { source: "/dashboard/campaigns", destination: "/dashboard/outreach", permanent: false },
      { source: "/dashboard/templates", destination: "/dashboard/outreach/templates", permanent: false },
      { source: "/dashboard/notifications", destination: "/dashboard/settings?tab=notifications", permanent: false },
      { source: "/company/:id", destination: "/dashboard/company?companyId=:id", permanent: false },
    ];
  },
};
module.exports = nextConfig;
