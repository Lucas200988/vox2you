import type { Metadata, Viewport } from 'next'
import './globals.css'

export const metadata: Metadata = {
  title: 'VOX2you CRM',
  description: 'CRM conversacional com agente comercial de IA',
}

// With the on-screen keyboard open, the page shrinks to the visible area (Android), so the message
// box stays right above the keyboard instead of being covered by it.
export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  interactiveWidget: 'resizes-content',
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="pt-BR">
      <body className="min-h-full">{children}</body>
    </html>
  )
}
