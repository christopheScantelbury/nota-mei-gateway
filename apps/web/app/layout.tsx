import type { Metadata, Viewport } from 'next'
import Script from 'next/script'
import localFont from 'next/font/local'
import { Toaster } from 'sonner'
import { ThemeProvider } from 'next-themes'
import { OrgStructuredData } from '@/components/seo/StructuredData'
import PWAProvider from '@/components/pwa/PWAProvider'
import NavigationProgress from '@/components/ui/NavigationProgress'
import DestravaNavegacao from '@/components/ui/DestravaNavegacao'
import CookieBanner from '@/components/consent/CookieBanner'
import AttributionCapture from '@/components/analytics/AttributionCapture'
import ErrorTrackingSetup from '@/components/ErrorTrackingSetup'
import { GA_ID, ADS_ID, gtagInitScript, gtagSrc } from '@/lib/analytics/gtag'
import './globals.css'

// ── Fonts ──────────────────────────────────────────────────────────────────
// Arquivos em app/fonts, com as licenças OFL: o build não baixa nada. São os do
// Google Fonts para o subconjunto latin. Outfit, Inter e DM Sans são variáveis,
// então um arquivo só atende todos os pesos.
const outfit = localFont({
  src: [
    { path: './fonts/outfit.woff2', weight: '400' },
    { path: './fonts/outfit.woff2', weight: '600' },
    { path: './fonts/outfit.woff2', weight: '700' },
    { path: './fonts/outfit.woff2', weight: '800' },
  ],
  variable: '--font-outfit',
  display: 'swap',
})

const inter = localFont({
  src: './fonts/inter.woff2',
  weight: '100 900',
  variable: '--font-inter',
  display: 'swap',
})

// DM Sans — nova tipografia oficial (brand-kit v2.0)
const dmSans = localFont({
  src: [
    { path: './fonts/dm-sans.woff2', weight: '300' },
    { path: './fonts/dm-sans.woff2', weight: '400' },
    { path: './fonts/dm-sans.woff2', weight: '500' },
    { path: './fonts/dm-sans.woff2', weight: '600' },
    { path: './fonts/dm-sans.woff2', weight: '700' },
  ],
  variable: '--font-dm-sans',
  display: 'swap',
})

const dmMono = localFont({
  src: [
    { path: './fonts/dm-mono-300.woff2', weight: '300' },
    { path: './fonts/dm-mono-400.woff2', weight: '400' },
    { path: './fonts/dm-mono-500.woff2', weight: '500' },
  ],
  variable: '--font-dm-mono',
  display: 'swap',
})

// ── Metadata ───────────────────────────────────────────────────────────────
const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? 'https://emitirnotafacil.com.br'

export const metadata: Metadata = {
  metadataBase: new URL(APP_URL),
  applicationName: 'NotaFácil',
  title: {
    // Default usado quando a página não define title — Chrome usa esse valor
    // no diálogo de instalação do PWA, então precisa ser o nome curto da marca.
    default: 'NotaFácil — Emissão de NFS-e Nacional',
    // Template vazio (%s) deixa cada layout aninhado controlar o título sem
    // duplicar sufixo — dashboard MEI vira "Painel — Nota Fácil MEI", etc.
    template: '%s',
  },
  description:
    'Emita NFS-e Nacional para MEI, ME e EPP em segundos. Pelo celular, sem complicação. Integração direta com a Receita Federal.',
  keywords: ['NFS-e', 'MEI', 'ME', 'EPP', 'nota fiscal', 'API', 'Receita Federal', 'emissão automática', 'NotaFácil'],
  authors: [{ name: 'ScantelburyDevs', url: 'https://scantelburydevs.com.br' }],
  creator: 'ScantelburyDevs',
  publisher: 'ScantelburyDevs',
  robots: { index: true, follow: true, googleBot: { index: true, follow: true } },
  // ── Favicon & ícones ──────────────────────────────────────────────────────
  icons: {
    icon: [
      { url: '/favicon.ico' },
      { url: '/favicon-16px.png', sizes: '16x16', type: 'image/png' },
      { url: '/favicon-32px.png', sizes: '32x32', type: 'image/png' },
      { url: '/favicon-72px.png', sizes: '72x72', type: 'image/png' },
      { url: '/favicon-96px.png', sizes: '96x96', type: 'image/png' },
      { url: '/favicon-256px.png', sizes: '256x256', type: 'image/png' },
    ],
    apple: [
      { url: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' },
      { url: '/favicon-120px.png', sizes: '120x120', type: 'image/png' },
      { url: '/favicon-152px.png', sizes: '152x152', type: 'image/png' },
    ],
    other: [
      { url: '/android-chrome-192x192.png', sizes: '192x192', type: 'image/png' },
      { url: '/android-chrome-512x512.png', sizes: '512x512', type: 'image/png' },
    ],
  },
  openGraph: {
    type: 'website',
    locale: 'pt_BR',
    url: APP_URL,
    siteName: 'NotaFácil',
    title: 'NotaFácil — Emissão de NFS-e Nacional',
    description: 'Emita NFS-e Nacional para MEI, ME e EPP em segundos. Pelo celular, sem complicação.',
    images: [{ url: '/og/og-gateway-1200x630.png', width: 1200, height: 630, alt: 'NotaFácil — Emissão de NFS-e Nacional' }],
  },
  twitter: {
    card: 'summary_large_image',
    title: 'NotaFácil — Emissão de NFS-e Nacional',
    description: 'Emita NFS-e Nacional para MEI, ME e EPP em segundos. Pelo celular, sem complicação.',
    images: ['/og/og-gateway-1200x630.png'],
    site:    '@scantelburydevs',
    creator: '@scantelburydevs',
  },
  manifest: '/manifest.json',
  // PWA / iOS Safari — meta tags para o "Adicionar à Tela de Início"
  appleWebApp: {
    capable:    true,
    title:      'NotaFácil',
    statusBarStyle: 'default',
  },
  // Verificação Google Search Console (e Bing). Configure as envs no Vercel:
  //   NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION=<código do GSC>
  //   NEXT_PUBLIC_BING_SITE_VERIFICATION=<código do Bing>
  // Sem env, o campo simplesmente não é renderizado.
  verification: {
    google: process.env.NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION,
    other: {
      'msvalidate.01': process.env.NEXT_PUBLIC_BING_SITE_VERIFICATION ?? '',
    },
  },
}

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  // themeColor adapts per scheme — browsers use the matching entry
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#F8FAFC' },
    { media: '(prefers-color-scheme: dark)',  color: '#0F172A' },
  ],
}

// ── Root Layout ────────────────────────────────────────────────────────────
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang="pt-BR"
      // suppressHydrationWarning evita mismatch entre SSR (sem classe) e
      // client (next-themes adiciona "light" ou "dark" antes de pintar)
      suppressHydrationWarning
      className={`${outfit.variable} ${inter.variable} ${dmSans.variable} ${dmMono.variable}`}
    >
      <head>
        <OrgStructuredData />
        {/* GA4 + Google Ads + Consent Mode v2 — só renderiza se alguma env de
            measurement estiver configurada (GA_ID e/ou ADS_ID). Ambos
            compartilham o mesmo gtag namespace. */}
        {(GA_ID || ADS_ID) && (
          <>
            <Script
              id="ga4-init"
              strategy="beforeInteractive"
              dangerouslySetInnerHTML={{ __html: gtagInitScript() }}
            />
            {gtagSrc() && (
              <Script
                src={gtagSrc()!}
                strategy="afterInteractive"
                async
              />
            )}
          </>
        )}
      </head>
      <body className="font-body antialiased">
        <ThemeProvider
          attribute="class"
          defaultTheme="light"
          enableSystem
          disableTransitionOnChange={false}
        >
          {/* Skip-to-main para teclado / leitores de tela (WCAG 2.1 AA 2.4.1) */}
          <a
            href="#main-content"
            className="sr-only focus:not-sr-only focus:fixed focus:top-4 focus:left-4 focus:z-[9999] focus:bg-brand-cyan focus:text-navy-900 focus:font-semibold focus:px-4 focus:py-2 focus:rounded-lg focus:text-sm"
          >
            Ir para o conteúdo principal
          </a>

          {/* Top-bar de progresso pra feedback imediato em qualquer navegação SPA */}
          <NavigationProgress />

          {/* Contorno do travamento de navegação do Next 15.5 */}
          <DestravaNavegacao />

          {children}

          {/* Banner LGPD de consent — só aparece na primeira visita (HIST-7.1) */}
          <CookieBanner />

          {/* Captura gclid/utm_* da URL de entrada. Independe do consent do
              GA4 de propósito: é como medimos se a campanha gera cadastro. */}
          <AttributionCapture />

          <PWAProvider />

          <ErrorTrackingSetup />

          {/* Toaster global — padrão obrigatório de feedback de erro/sucesso
              em todas as telas. Veja memory/design_system.md "Toast padrão". */}
          <Toaster
            theme="system"
            position="top-center"
            richColors
            closeButton
            duration={6000}
            visibleToasts={4}
            toastOptions={{
              classNames: {
                toast:
                  '!bg-white dark:!bg-navy-800 !border !border-navy-600 !text-text-1 font-body !text-sm !shadow-lg',
                title: '!text-text-1 !font-semibold',
                description: '!text-text-2',
                actionButton: '!bg-brand-blue dark:!bg-brand-cyan !text-white',
                cancelButton: '!bg-navy-700 !text-text-2',
                closeButton: '!bg-white dark:!bg-navy-700 !text-text-2 !border-navy-600',
              },
            }}
          />
        </ThemeProvider>
      </body>
    </html>
  )
}
