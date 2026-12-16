'use client'

import { useState } from 'react'
import type { APIKey } from '@/app/(dashboard)/api-keys/page'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import AvisoSemCriacao from '@/components/dashboard/AvisoSemCriacao'
import FraseDaEmpresa from '@/components/dashboard/FraseDaEmpresa'
import type { EmpresaDaTela } from '@/lib/empresa-da-tela'

type Env = 'live' | 'test'

interface Props {
  initialKeys: APIKey[]
  planName: string
  maxKeys: number
  /** de quem são as chaves, e onde a nova é criada (#372) */
  empresa?: EmpresaDaTela
  /** Conta de desenvolvedor (/cadastro/dev, sem empresa): só chaves sk_test_ (sandbox). */
  devMode?: boolean
  /** false: o plano não inclui a API; as chaves que já existem continuam visíveis e revogáveis (#395). */
  podeCriar?: boolean
}

function formatDate(iso: string) {
  return new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeZone: 'America/Sao_Paulo' }).format(new Date(iso))
}

function envFromPrefix(prefix: string): Env {
  return prefix.startsWith('sk_test_') ? 'test' : 'live'
}

function maskKey(prefix: string) {
  return `${prefix}••••••••••••••••••••••••••••••••••••••••••••••••`
}

// ── Revoke confirmation modal ─────────────────────────────────────────────────
function RevokeModal({
  keyLabel,
  onConfirm,
  onCancel,
  loading,
}: {
  keyLabel: string
  onConfirm: () => void
  onCancel: () => void
  loading: boolean
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
      <div className="bg-navy-700 border border-navy-600 rounded-2xl p-6 w-full max-w-sm">
        <h3 className="font-display font-bold text-lg text-text-1 mb-2">Revogar API Key</h3>
        <p className="text-sm text-text-2 mb-1">
          Você está prestes a revogar a chave:
        </p>
        <code className="block text-xs font-mono text-brand-cyan bg-navy-900 rounded-lg px-3 py-2 mb-4 break-all">
          {keyLabel}
        </code>
        <p className="text-sm text-nota-rejeitada font-semibold mb-5">
          ⚠️ Esta ação é irreversível. Qualquer integração que usar esta chave irá falhar.
        </p>
        <div className="flex gap-3">
          <Button variant="danger" className="flex-1" onClick={onConfirm} loading={loading}>
            {loading ? 'Revogando...' : 'Revogar'}
          </Button>
          <Button variant="secondary" className="flex-1" onClick={onCancel} disabled={loading}>
            Cancelar
          </Button>
        </div>
      </div>
    </div>
  )
}

// ── Create modal ──────────────────────────────────────────────────────────────
function CreateModal({
  onConfirm,
  onCancel,
  loading,
  devMode = false,
  empresa,
}: {
  onConfirm: (label: string, env: Env) => void
  onCancel: () => void
  loading: boolean
  devMode?: boolean
  empresa?: EmpresaDaTela
}) {
  const [label, setLabel] = useState('')
  const [env, setEnv]     = useState<Env>(devMode ? 'test' : 'live')

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
      <div className="bg-navy-700 border border-navy-600 rounded-2xl p-6 w-full max-w-sm">
        <h3 className="font-display font-bold text-lg text-text-1 mb-4">Nova API Key</h3>
        <FraseDaEmpresa empresa={empresa} className="-mt-2 mb-4">A chave será de</FraseDaEmpresa>

        <div className="flex flex-col gap-4">
          <div>
            <label className="text-sm font-medium text-text-1 block mb-1">Ambiente</label>
            <div className="flex gap-2">
              {((devMode ? ['test'] : ['live', 'test']) as Env[]).map(e => (
                <button
                  key={e}
                  onClick={() => setEnv(e)}
                  className={[
                    'flex-1 py-2.5 rounded-lg text-sm font-semibold border transition',
                    env === e
                      ? e === 'live'
                        ? 'bg-nota-autorizada/15 border-nota-autorizada text-nota-autorizada'
                        : 'bg-nota-upgrade/15 border-nota-upgrade text-nota-upgrade'
                      : 'border-navy-600 text-text-2 hover:border-brand-cyan hover:text-text-1',
                  ].join(' ')}
                >
                  {e === 'live' ? '🟢 Produção' : '🟣 Sandbox'}
                </button>
              ))}
            </div>
            <p className="text-xs text-text-2 mt-1.5">
              {env === 'live'
                ? 'Chave sk_live_ — emite NFS-e reais na Receita Federal.'
                : 'Chave sk_test_ — somente ambiente de sandbox, sem emissões reais.'}
            </p>
            {devMode && (
              <p className="text-xs text-text-2 mt-1">
                Chaves de produção (sk_live_) ficam disponíveis depois que você{' '}
                <a href="/cadastro/me" className="text-brand-cyan hover:underline">cadastrar uma empresa emissora</a>.
              </p>
            )}
          </div>

          <div>
            <label className="text-sm font-medium text-text-1 block mb-1">
              Label <span className="text-text-2 font-normal">(opcional)</span>
            </label>
            <input
              className="bg-navy-900 border border-navy-600 rounded-lg px-3 py-2.5 text-sm text-text-1 placeholder:text-text-2 focus:outline-none focus:border-brand-cyan transition w-full"
              placeholder="Ex: ERP Produção, Integração Zapier"
              value={label}
              onChange={e => setLabel(e.target.value)}
              autoFocus
              onKeyDown={e => { if (e.key === 'Enter') onConfirm(label, env) }}
            />
          </div>
        </div>

        <div className="flex gap-3 mt-5">
          <Button variant="primary" className="flex-1" onClick={() => onConfirm(label, env)} loading={loading}>
            {loading ? 'Criando...' : 'Criar chave'}
          </Button>
          <Button variant="secondary" className="flex-1" onClick={onCancel} disabled={loading}>
            Cancelar
          </Button>
        </div>
      </div>
    </div>
  )
}

// ── Key row ───────────────────────────────────────────────────────────────────
function KeyRow({
  k,
  onRevoke,
  comSelo,
}: {
  k: APIKey
  onRevoke: (k: APIKey) => void
  comSelo: boolean
}) {
  const revoked = Boolean(k.revoked_at)
  return (
    <div className="flex flex-col sm:flex-row sm:items-center gap-3 sm:gap-4 px-3 sm:px-4 py-3 group">
      <div className="flex-1 min-w-0">
        <p className={`font-mono text-xs sm:text-sm break-all ${revoked ? 'text-text-2 line-through' : 'text-brand-cyan'}`}>
          {maskKey(k.key_prefix)}
        </p>
        <p className="text-xs text-text-2 mt-0.5 break-words">
          {k.label ? <span className="font-medium">{k.label} · </span> : null}
          Criada em {formatDate(k.created_at)}
          {revoked && k.revoked_at ? ` · Revogada em ${formatDate(k.revoked_at)}` : ''}
        </p>
      </div>

      <div className="flex items-center justify-between sm:justify-end gap-2 sm:gap-3 shrink-0">
        {comSelo && k.empresa_id === null && <Badge variant="secondary" className="whitespace-nowrap">Conta de desenvolvedor</Badge>}
        <span className={`shrink-0 text-xs font-semibold px-2 py-0.5 rounded-full border ${
          revoked
            ? 'text-text-2 border-navy-600 bg-navy-700'
            : 'text-nota-autorizada border-nota-autorizada/40 bg-nota-autorizada/10'
        }`}>
          {revoked ? 'Revogada' : 'Ativa'}
        </span>

        {!revoked && (
          <Button
            variant="destructive"
            size="sm"
            onClick={() => onRevoke(k)}
            className="shrink-0 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 focus:opacity-100"
          >
            Revogar
          </Button>
        )}
      </div>
    </div>
  )
}

// ── Section (live / test) ─────────────────────────────────────────────────────
function KeySection({
  env,
  keys,
  onRevoke,
  comSelo,
}: {
  env: Env
  keys: APIKey[]
  onRevoke: (k: APIKey) => void
  /** identifica as chaves da conta de desenvolvedor, quando a conta já tem empresa */
  comSelo: boolean
}) {
  const active  = keys.filter(k => !k.revoked_at)
  const revoked = keys.filter(k => k.revoked_at)
  const [showRevoked, setShowRevoked] = useState(false)

  const title = env === 'live' ? '🟢 Produção' : '🟣 Sandbox'
  const desc  = env === 'live'
    ? 'Chaves sk_live_ — usadas para emitir NFS-e reais.'
    : 'Chaves sk_test_ — somente para testes e desenvolvimento.'

  return (
    <div className="rounded-xl border border-navy-600 overflow-hidden">
      <div className="px-4 py-3 border-b border-navy-600 bg-navy-700/50">
        <p className="font-semibold text-sm text-text-1">{title}</p>
        <p className="text-xs text-text-2 mt-0.5">{desc}</p>
      </div>

      {active.length === 0 ? (
        <p className="px-4 py-5 text-sm text-text-2">Nenhuma chave ativa neste ambiente.</p>
      ) : (
        <div className="divide-y divide-navy-600">
          {active.map(k => (
            <KeyRow key={k.id} k={k} onRevoke={onRevoke} comSelo={comSelo} />
          ))}
        </div>
      )}

      {revoked.length > 0 && (
        <div className="border-t border-navy-600">
          <button
            onClick={() => setShowRevoked(v => !v)}
            className="w-full text-left px-4 py-2.5 text-xs text-text-2 hover:text-text-1 transition flex items-center gap-1"
          >
            <span>{showRevoked ? '▾' : '▸'}</span>
            {revoked.length} chave{revoked.length !== 1 ? 's' : ''} revogada{revoked.length !== 1 ? 's' : ''}
          </button>
          {showRevoked && (
            <div className="divide-y divide-navy-600 opacity-60">
              {revoked.map(k => <KeyRow key={k.id} k={k} onRevoke={onRevoke} comSelo={comSelo} />)}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// ── Main ──────────────────────────────────────────────────────────────────────
export default function APIKeysManager({ initialKeys, planName, maxKeys, devMode = false, empresa, podeCriar = true }: Props) {
  const [keys, setKeys]           = useState(initialKeys)
  const [showCreate, setShowCreate] = useState(false)
  const [creating, setCreating]   = useState(false)
  const [revoking, setRevoking]   = useState<APIKey | null>(null)
  const [revokeLoading, setRevokeLoading] = useState(false)
  const [newKey, setNewKey]       = useState<string | null>(null)
  const [copied, setCopied]       = useState(false)
  const [toast, setToast]         = useState<{ msg: string; type: 'ok' | 'err' } | null>(null)

  const activeCount = keys.filter(k => !k.revoked_at).length

  function showToast(msg: string, type: 'ok' | 'err') {
    setToast({ msg, type })
    setTimeout(() => setToast(null), 4000)
  }

  async function handleCreate(label: string, env: Env) {
    setCreating(true)
    try {
      const res = await fetch('/api/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label, env, empresa_id: empresa?.id }),
      })
      const d = await res.json()
      if (res.ok) {
        setNewKey(d.key)
        setKeys(prev => [{
          id: d.id,
          key_prefix: d.prefix,
          label: label.trim() || null,
          created_at: new Date().toISOString(),
          revoked_at: null,
        }, ...prev])
        setShowCreate(false)
      } else {
        showToast(d.message ?? 'Erro ao criar chave.', 'err')
        setShowCreate(false)
      }
    } catch {
      showToast('Falha de conexão.', 'err')
      setShowCreate(false)
    } finally {
      setCreating(false)
    }
  }

  async function handleRevoke() {
    if (!revoking) return
    setRevokeLoading(true)
    try {
      const res = await fetch(`/api/keys?id=${revoking.id}`, { method: 'DELETE' })
      if (res.ok) {
        setKeys(prev => prev.map(k =>
          k.id === revoking.id ? { ...k, revoked_at: new Date().toISOString() } : k
        ))
        showToast('API Key revogada com sucesso.', 'ok')
      } else {
        const d = await res.json().catch(() => ({}))
        showToast(d.message ?? 'Erro ao revogar chave.', 'err')
      }
    } catch {
      showToast('Falha de conexão.', 'err')
    } finally {
      setRevokeLoading(false)
      setRevoking(null)
    }
  }

  function copyNewKey() {
    if (!newKey) return
    navigator.clipboard.writeText(newKey).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    })
  }

  const liveKeys = keys.filter(k => envFromPrefix(k.key_prefix) === 'live')
  const testKeys = keys.filter(k => envFromPrefix(k.key_prefix) === 'test')

  return (
    <div className="flex flex-col gap-6">
      <FraseDaEmpresa empresa={empresa}>Chaves de</FraseDaEmpresa>

      {!podeCriar && <AvisoSemCriacao requiredPlan="Starter" />}

      {/* Plan + quota bar */}
      {podeCriar && <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl border border-navy-600 bg-navy-700 px-4 sm:px-5 py-4">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-text-1">Plano {planName}</p>
          <p className="text-xs text-text-2 mt-0.5">
            {activeCount} de {maxKeys} chaves ativas utilizadas
          </p>
        </div>
        <div className="flex flex-col items-stretch sm:items-end gap-1.5 w-full sm:w-auto">
          <div className="w-full sm:w-40 h-1.5 rounded-full bg-navy-600 overflow-hidden">
            <div
              className="h-full rounded-full bg-brand-cyan transition-all"
              style={{ width: `${Math.min(100, (activeCount / maxKeys) * 100)}%` }}
            />
          </div>
          <p className="text-xs text-text-2 text-right">{activeCount}/{maxKeys}</p>
        </div>
      </div>}

      {/* Toast */}
      {toast && (
        <div className={`rounded-lg border px-4 py-3 text-sm ${
          toast.type === 'ok'
            ? 'border-nota-autorizada/40 bg-nota-autorizada/10 text-nota-autorizada'
            : 'border-nota-rejeitada/40 bg-nota-rejeitada/10 text-nota-rejeitada'
        }`}>
          {toast.msg}
        </div>
      )}

      {/* New key one-time display */}
      {newKey && (
        <div className="rounded-xl border border-brand-cyan/40 bg-brand-cyan/5 p-4">
          <p className="text-sm font-semibold text-brand-cyan mb-2">
            🔑 Sua nova API Key — exibida apenas uma vez
          </p>
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
            <code className="flex-1 bg-navy-900 rounded-lg px-3 py-2 text-xs font-mono text-text-1 break-all">
              {newKey}
            </code>
            <Button variant="outline" size="sm" className="shrink-0" onClick={copyNewKey}>
              {copied ? '✓ Copiado' : 'Copiar'}
            </Button>
          </div>
          <p className="text-xs text-text-2 mt-2">
            ⚠️ Guarde-a agora — ela não será exibida novamente.
          </p>
          <button
            onClick={() => setNewKey(null)}
            className="mt-2 text-xs text-text-2 underline hover:text-nota-rejeitada transition"
          >
            Fechar
          </button>
        </div>
      )}

      {/* Sections */}
      {!devMode && <KeySection env="live" keys={liveKeys} onRevoke={setRevoking} comSelo />}
      <KeySection env="test" keys={testKeys} onRevoke={setRevoking} comSelo={!devMode} />

      {/* Create button */}
      {podeCriar && <div>
        <Button
          variant="outline"
          onClick={() => setShowCreate(true)}
          disabled={activeCount >= maxKeys}
        >
          + Criar nova API Key
        </Button>
        {activeCount >= maxKeys && (
          <p className="text-xs text-text-2 mt-2">
            {devMode ? (
              <>Limite de chaves sandbox atingido — revogue uma chave antiga para criar outra.</>
            ) : (
              <>
                Limite do plano atingido.{' '}
                <a href="/billing" className="text-brand-cyan hover:underline">Fazer upgrade →</a>
              </>
            )}
          </p>
        )}
      </div>}

      {/* Modals */}
      {showCreate && (
        <CreateModal
          onConfirm={handleCreate}
          onCancel={() => setShowCreate(false)}
          loading={creating}
          devMode={devMode}
          empresa={empresa}
        />
      )}
      {revoking && (
        <RevokeModal
          keyLabel={maskKey(revoking.key_prefix)}
          onConfirm={handleRevoke}
          onCancel={() => setRevoking(null)}
          loading={revokeLoading}
        />
      )}
    </div>
  )
}
