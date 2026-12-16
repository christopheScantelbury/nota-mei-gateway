import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { empresaDoCadastro, responderRecusa } from '@/lib/empresa-da-acao'

function randomHex(bytes: number): string {
  const arr = new Uint8Array(bytes)
  crypto.getRandomValues(arr)
  return Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('')
}

async function sha256Hex(input: string): Promise<string> {
  const enc = new TextEncoder()
  const buf = await crypto.subtle.digest('SHA-256', enc.encode(input))
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('')
}

// POST /api/keys — create a new API key
export async function POST(request: NextRequest): Promise<NextResponse> {
  const supabase = await createClient()
  const { data: { session } } = await supabase.auth.getSession()
  if (!session) return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 })

  let body: { label?: string; env?: 'live' | 'test'; empresa_id?: unknown }
  try { body = (await request.json()) ?? {} } catch { body = {} }

  // A chave emite pela empresa em que foi criada: vale a que a tela mostrou (#372).
  const escolha = await empresaDoCadastro(supabase, session.user.id, body.empresa_id)
  const semEmpresa = 'recusa' in escolha && escolha.recusa.error === 'NO_EMPRESA'

  // Conta de desenvolvedor (/cadastro/dev): sem empresa. Só pode ter chaves
  // sk_test_ (sandbox), vinculadas ao user_id — RLS api_keys_insert_own_dev.
  // Antes caía no 404 "Empresa não encontrada" e o dev não conseguia criar chave.
  if (semEmpresa && session.user.user_metadata?.is_dev_account === true) {
    const rawKey = `sk_test_${randomHex(32)}`
    const { data, error } = await supabase.from('api_keys').insert({
      user_id:    session.user.id,
      empresa_id: null,
      key_hash:   await sha256Hex(rawKey),
      key_prefix: 'sk_test_',
      label:      body.label?.trim() || null,
    }).select('id').single<{ id: string }>()
    if (error) {
      return NextResponse.json({ error: 'INTERNAL_ERROR', message: error.message }, { status: 500 })
    }
    return NextResponse.json({ id: data.id, key: rawKey, prefix: 'sk_test_' }, { status: 201 })
  }

  if (semEmpresa) {
    return NextResponse.json(
      { error: 'NOT_FOUND', message: 'Empresa não encontrada para este usuário.' },
      { status: 404 },
    )
  }
  if ('recusa' in escolha) return responderRecusa(escolha.recusa)

  const env    = body.env === 'test' ? 'test' : 'live'
  const rawHex = randomHex(32)
  const rawKey = `sk_${env}_${rawHex}`
  const prefix = `sk_${env}_`
  const hash   = await sha256Hex(rawKey)

  const { data, error } = await supabase
    .from('api_keys')
    .insert({
      empresa_id: escolha.empresaId,
      key_hash:   hash,
      key_prefix: prefix,
      label:      body.label?.trim() || null,
    })
    .select('id')
    .single<{ id: string }>()

  if (error) {
    return NextResponse.json({ error: 'INTERNAL_ERROR', message: error.message }, { status: 500 })
  }

  return NextResponse.json({ id: data.id, key: rawKey, prefix }, { status: 201 })
}

// DELETE /api/keys?id=<keyId> — revoke a key (RLS enforces ownership)
export async function DELETE(request: NextRequest): Promise<NextResponse> {
  const supabase = await createClient()
  const { data: { session } } = await supabase.auth.getSession()
  if (!session) return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 })

  const id = request.nextUrl.searchParams.get('id')
  if (!id) return NextResponse.json({ error: 'VALIDATION_ERROR', message: 'id obrigatório' }, { status: 422 })

  // RLS (empresa_own_api_keys / api_keys_update_own_dev) garante que o user só revoga as próprias chaves
  const { data, error } = await supabase
    .from('api_keys')
    .update({ revoked_at: new Date().toISOString() })
    .eq('id', id)
    .is('revoked_at', null)
    .select('id')

  // Nenhuma linha alterada (ou id que nem é um uuid, erro 22P02): a resposta é a
  // mesma para chave inexistente, de outra conta ou já revogada (#395).
  if (error?.code === '22P02' || (!error && !data?.length)) {
    return NextResponse.json(
      { error: 'NOT_FOUND', message: 'Esta chave não foi encontrada ou já estava revogada. Recarregue a página para ver a lista atual.' },
      { status: 404 },
    )
  }
  if (error) {
    return NextResponse.json({ error: 'INTERNAL_ERROR', message: error.message }, { status: 500 })
  }

  return new NextResponse(null, { status: 204 })
}
