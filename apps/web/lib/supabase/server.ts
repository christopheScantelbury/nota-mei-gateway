import { createServerClient } from '@supabase/ssr'
import { cookies } from 'next/headers'

// Assíncrono desde o Next 15: cookies() passou a devolver uma Promise.
export async function createClient() {
  const cookieStore = await cookies()

  return createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return cookieStore.getAll()
        },
        setAll(
          cookiesToSet: {
            name: string
            value: string
            options: Parameters<typeof cookieStore.set>[2]
          }[]
        ) {
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options)
            )
          } catch {
            // Ignorado em Server Components — middleware cuida da sessão
          }
        },
      },
    }
  )
}
