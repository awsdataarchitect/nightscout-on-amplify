import type { Metadata } from 'next'
import './globals.css'

export const metadata: Metadata = {
  title: 'Nightscout on Amplify Gen 3',
  description: 'Private CGM follower site. Not for medical decisions.',
  robots: { index: false, follow: false },
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  )
}
