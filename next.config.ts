import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  // Browser code cannot read process.env at runtime, so the build inlines these two values.
  // The publishable key is safe in the browser: it grants only what RLS allows.
  env: {
    NEXT_PUBLIC_BACKEND_URL: process.env.AMPLIFY_BACKEND_URL,
    NEXT_PUBLIC_BACKEND_KEY: process.env.AMPLIFY_BACKEND_PUBLISHABLE_KEY,
  },
}

export default nextConfig
