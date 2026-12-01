const allowedDevOrigins = ['localhost', '127.0.0.1', 'eluvix.local'];
for (const raw of [process.env.NEXTAUTH_URL, process.env.BIND_HOST, process.env.ELUVIX_HOST]) {
  if (!raw) continue;
  try {
    const host = raw.includes('://') ? new URL(raw).hostname : raw;
    const clean = host.replace(/^\[|\]$/g, '');
    if (clean && !allowedDevOrigins.includes(clean)) {
      allowedDevOrigins.push(clean);
    }
  } catch {}
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "standalone",
  allowedDevOrigins,
  serverExternalPackages: ['@eluvix/router-core', 'better-sqlite3'],
  async rewrites() {
    return [
      {
        source: '/v1/:path*',
        destination: '/api/v1/:path*',
      },
    ];
  },
};

export default nextConfig;
