# CLAUDE.md — Nota MEI Gateway
> Manifesto de desenvolvimento para Claude Code · ScantelburyDevs

---

## 1. IDENTIDADE DO PROJETO

**Produto:** Nota MEI Gateway  
**Empresa:** ScantelburyDevs  
**Tagline:** Build · Migrate · Innovate  
**Slogan:** Seu código. Nossa precisão.  
**Descrição:** API REST em Go para emissão automatizada de NFS-e para MEI via Receita Federal Nacional.

---

## 2. STACK TÉCNICA — DECISÕES FINAIS

### Backend (API principal)
| Componente | Tecnologia | Motivo |
|---|---|---|
| Linguagem | **Go 1.23+** | Performance, baixo custo de memória no Railway |
| Framework HTTP | **Fiber v2** | API simples, middlewares prontos, inspirado no Express |
| Banco de dados | **Supabase** (PostgreSQL 15) | Gerenciado, RLS nativo, Storage incluso, free tier |
| Cache / Rate limit | **Redis** (Railway add-on) | Sliding window, BillingGuard, cache NBS |
| Fila de mensagens | **CloudAMQP** (RabbitMQ free) | Webhook engine, 1M msg/mês grátis |
| Certificados | **Postgres `cert_secrets` (AES-256-GCM)** | Chave-mestra `CERT_MASTER_KEY` só no Railway; A1 aberto só em memória. AWS encerrada em 03/11/2026 |
| Assinatura XML | **xmlsec1** (binding Go) | Padrão ABRASF para NFS-e Nacional |
| Validação NFS-e | **Receita Federal API** (NFS-e Nacional v1.2) | API oficial, mTLS obrigatório |

### Frontend (Dashboard + Landing)
| Componente | Tecnologia |
|---|---|
| Framework | **Next.js 15** (App Router) |
| Deploy | **Vercel** (Hobby → Pro quando necessário) |
| Auth (humanos) | **Supabase Auth** (Magic Link) |
| Auth (máquinas) | **API Keys** sk_live_ / sk_test_ |
| Estilização | **Tailwind CSS** + design tokens NotaFácil |

### Billing
| Componente | Tecnologia |
|---|---|
| Pagamentos | **Stripe** (Checkout + Customer Portal + Webhooks) |
| Billing recorrente | Stripe Subscriptions (BRL, mensal) |
| Excedentes | Stripe Metered Billing (por nota acima do limite) |

### Infra / Deploy
| Serviço | Plataforma | Custo estimado MVP |
|---|---|---|
| API Go | **Railway** | ~$10-20/mês |
| Webhook Worker | **Railway** (serviço separado) | ~$2-5/mês |
| Banco + Auth + Storage | **Supabase** | $0 (free) → $25/mês (pro) |
| Dashboard + Landing | **Vercel** | $0 (hobby) → $20/mês (pro) |
| Redis | **Railway add-on** | ~$3/mês |
| RabbitMQ | **CloudAMQP free** | $0 |
| Métricas | **Grafana Cloud free** | $0 |
| Certificados + XML/PDF | **Supabase** (tabela `cert_secrets` + Storage) | $0 |
| **Total MVP** | | **~$16-50/mês** |

---

## 3. ESTRUTURA DO MONOREPO

```
nota-mei-gateway/
├── apps/
│   ├── api/                        # Go + Fiber → Railway
│   │   ├── cmd/
│   │   │   ├── server/main.go      # Entry: API principal (porta 8080)
│   │   │   └── worker/main.go      # Entry: Webhook consumer RabbitMQ
│   │   ├── internal/
│   │   │   ├── auth/               # API Keys, middleware Bearer
│   │   │   ├── billing/            # BillingGuard, contadores, Stripe
│   │   │   ├── document/           # RPS builder, assinatura XML
│   │   │   ├── nfse/               # Adapter Receita Federal (mTLS)
│   │   │   ├── webhook/            # Publisher + Consumer RabbitMQ
│   │   │   └── config/             # Carregamento de variáveis de ambiente
│   │   ├── pkg/
│   │   │   ├── cert/               # CertProvider: DBProvider (cert_secrets, AES-256-GCM)
│   │   │   ├── stripe/             # Cliente Stripe wrapper
│   │   │   └── supabase/           # Cliente Supabase (pgx pool)
│   │   ├── go.mod                  # módulo: github.com/christopheScantelbury/nota-mei-gateway/api
│   │   ├── go.sum
│   │   ├── Dockerfile              # multi-stage: builder + runtime alpine
│   │   └── railway.toml            # configuração Railway declarativa
│   └── web/                        # Next.js 15 → Vercel
│       ├── app/
│       │   ├── (landing)/          # Landing page pública (SSG)
│       │   │   └── page.tsx
│       │   ├── (dashboard)/        # Dashboard autenticado (SSR)
│       │   │   ├── layout.tsx      # verifica sessão Supabase
│       │   │   ├── notas/
│       │   │   └── billing/
│       │   └── (onboarding)/       # Cadastro de MEI
│       │       └── cadastro/
│       ├── components/
│       │   ├── ui/                 # shadcn/ui componentes base
│       │   └── nota/               # componentes específicos do produto
│       ├── lib/
│       │   ├── supabase/           # createServerClient + createBrowserClient
│       │   └── stripe/             # loadStripe helper
│       ├── public/
│       │   └── brand/              # logos, ícones da identidade visual
│       ├── package.json
│       └── next.config.ts
├── supabase/
│   ├── migrations/                 # arquivos .sql versionados
│   ├── seed.sql                    # dados iniciais (planos)
│   └── config.toml                 # supabase CLI config
├── docs/
│   ├── architecture.md             # diagrama e decisões de arquitetura
│   ├── receita-erros.md            # mapeamento de códigos de rejeição
│   ├── postman-collection.json     # collection Postman v2.1
│   └── load-test-report.md         # resultado dos testes k6
├── .github/
│   └── workflows/
│       ├── ci.yml                  # lint + test (todo PR)
│       ├── deploy.yml              # deploy da API no Railway (só quando apps/api muda)
│       └── indexnow.yml            # notifica buscadores (só quando o site muda)
├── turbo.json                      # Turborepo pipelines
├── package.json                    # root workspace
├── Makefile                        # comandos unificados
└── CLAUDE.md                       # este arquivo
```

---

## 4. MODELO DE DADOS (Supabase / PostgreSQL)

### Tabelas principais

```sql
-- MEIs cadastrados
CREATE TABLE meis (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  cnpj                  VARCHAR(14) UNIQUE NOT NULL,
  razao_social          VARCHAR(255) NOT NULL,
  email                 VARCHAR(255) UNIQUE NOT NULL,
  municipio_ibge        VARCHAR(7) NOT NULL,
  cert_secret_arn       TEXT,                          -- referência "db:<nome>" em cert_secrets
  stripe_customer_id    VARCHAR(255) UNIQUE,
  created_at            TIMESTAMPTZ DEFAULT NOW(),
  updated_at            TIMESTAMPTZ DEFAULT NOW()
);

-- API Keys para autenticação B2B
CREATE TABLE api_keys (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  mei_id      UUID REFERENCES meis(id) ON DELETE CASCADE,
  key_hash    VARCHAR(64) UNIQUE NOT NULL,             -- SHA-256 da chave real
  key_prefix  VARCHAR(10) NOT NULL,                    -- sk_live_ ou sk_test_
  label       VARCHAR(100),
  revoked_at  TIMESTAMPTZ,
  created_at  TIMESTAMPTZ DEFAULT NOW()
);

-- Planos disponíveis
CREATE TABLE planos (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  nome                VARCHAR(50) NOT NULL,            -- Trial, Starter, Basic, Pro, Business
  emissoes_limite     INTEGER NOT NULL,
  preco_mensal_brl    DECIMAL(10,2),
  preco_excedente_brl DECIMAL(10,4),
  stripe_price_id     VARCHAR(255),
  stripe_product_id   VARCHAR(255),
  ativo               BOOLEAN DEFAULT true
);

-- Assinaturas ativas por MEI
CREATE TABLE emissoes_mensais (
  id                          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  mei_id                      UUID REFERENCES meis(id) ON DELETE CASCADE,
  plano_id                    UUID REFERENCES planos(id),
  competencia                 VARCHAR(7) NOT NULL,     -- AAAA-MM
  total_emitidas              INTEGER DEFAULT 0,
  stripe_subscription_id      VARCHAR(255),
  stripe_subscription_status  VARCHAR(50),             -- active, past_due, canceled
  stripe_subscription_item_id VARCHAR(255),            -- para metered billing
  renovacao_em                TIMESTAMPTZ,
  created_at                  TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(mei_id, competencia)
);

-- Notas fiscais emitidas
CREATE TABLE notas_fiscais (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  mei_id              UUID REFERENCES meis(id) ON DELETE RESTRICT,
  numero_rps          BIGINT NOT NULL,
  status              VARCHAR(20) NOT NULL DEFAULT 'PROCESSANDO',
                      -- PROCESSANDO | AUTORIZADA | REJEITADA | CANCELADA | ERRO_TEMPORARIO
  protocolo_receita   VARCHAR(100),
  numero_nfse         VARCHAR(50),
  codigo_verificacao  VARCHAR(50),
  xml_enviado         TEXT,
  xml_retorno         TEXT,
  pdf_path            TEXT,                            -- Supabase Storage path
  webhook_url         TEXT,
  webhook_entregue    BOOLEAN DEFAULT false,
  webhook_tentativas  INTEGER DEFAULT 0,
  idempotency_key     VARCHAR(255) UNIQUE,
  tomador_doc         VARCHAR(14),
  tomador_nome        VARCHAR(255),
  valor_servico       DECIMAL(12,2),
  competencia         VARCHAR(7),                      -- AAAA-MM
  erro_codigo         VARCHAR(20),
  erro_descricao      TEXT,
  cancelada_em        TIMESTAMPTZ,
  emitida_em          TIMESTAMPTZ,
  created_at          TIMESTAMPTZ DEFAULT NOW(),
  updated_at          TIMESTAMPTZ DEFAULT NOW(),
  CONSTRAINT status_values CHECK (status IN ('PROCESSANDO','AUTORIZADA','REJEITADA','CANCELADA','ERRO_TEMPORARIO'))
);

-- Deduplicação de eventos Stripe
CREATE TABLE stripe_events (
  stripe_event_id  VARCHAR(255) PRIMARY KEY,
  tipo             VARCHAR(100),
  processado_em    TIMESTAMPTZ DEFAULT NOW()
);
```

### Índices críticos
```sql
CREATE UNIQUE INDEX ON api_keys(key_hash);
CREATE INDEX ON notas_fiscais(mei_id, competencia);
CREATE INDEX ON notas_fiscais(status) WHERE status = 'PROCESSANDO';
CREATE INDEX ON emissoes_mensais(mei_id, competencia);
```

### Row Level Security (RLS)
```sql
ALTER TABLE meis              ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_keys          ENABLE ROW LEVEL SECURITY;
ALTER TABLE planos            ENABLE ROW LEVEL SECURITY;
ALTER TABLE emissoes_mensais  ENABLE ROW LEVEL SECURITY;
ALTER TABLE notas_fiscais     ENABLE ROW LEVEL SECURITY;
ALTER TABLE stripe_events     ENABLE ROW LEVEL SECURITY;

CREATE POLICY "mei_own_data_meis" ON meis
  FOR ALL USING (id = auth.uid());

CREATE POLICY "mei_own_data_api_keys" ON api_keys
  FOR ALL USING (mei_id = auth.uid());

CREATE POLICY "mei_own_data_emissoes" ON emissoes_mensais
  FOR ALL USING (mei_id = auth.uid());

CREATE POLICY "mei_own_data_notas" ON notas_fiscais
  FOR ALL USING (mei_id = auth.uid());

CREATE POLICY "planos_public_read" ON planos
  FOR SELECT USING (true);
```

---

## 5. API — CONTRATOS PRINCIPAIS

### Autenticação
```
Authorization: Bearer sk_live_<hex64>
```

### Endpoints

| Método | Path | Auth | Descrição |
|---|---|---|---|
| POST | /v1/auth/register | ❌ | Cadastrar MEI + upload cert A1 |
| POST | /v1/auth/certificate | ✅ | Renovar certificado A1 |
| POST | /v1/nfse | ✅ | **Emitir nota fiscal** |
| GET | /v1/nfse | ✅ | Listar notas (paginado) |
| GET | /v1/nfse/:id | ✅ | Consultar status da nota |
| DELETE | /v1/nfse/:id | ✅ | Cancelar nota autorizada |
| GET | /v1/nfse/:id/pdf | ✅ | Download PDF |
| GET | /v1/nfse/:id/xml | ✅ | Download XML |
| GET | /v1/billing/usage | ✅ | Consumo do mês atual |
| GET | /v1/billing/portal | ✅ | URL do Customer Portal Stripe |
| POST | /v1/billing/checkout | ✅ | Criar Stripe Checkout Session |
| POST | /v1/webhooks/stripe | ❌ | Receber eventos Stripe (assinatura própria) |
| GET | /v1/health | ❌ | Health check (db, redis, rabbitmq, receita) |
| GET | /metrics | ❌ (IP whitelist) | Métricas Prometheus |

### Request de emissão (POST /v1/nfse)
```json
{
  "servico": {
    "codigo_nbs": "01.01.01.10",
    "discriminacao": "Desenvolvimento de software conforme contrato",
    "valor": 3500.00,
    "aliquota_iss": 2.0
  },
  "tomador": {
    "tipo": "PJ",
    "documento": "12345678000190",
    "razao_social": "Empresa Cliente LTDA",
    "email": "financeiro@empresa.com",
    "endereco": {                       // opcional — se vier, completo (XSD TCEndereco)
      "logradouro": "Av. Paulista", "numero": "1000", "complemento": "Conj 42",
      "bairro": "Bela Vista", "cep": "01310100", "municipio_ibge": "3550308"
    }
  },
  "competencia": "2026-04",
  "webhook_url": "https://erp.empresa.com/webhooks/nfse"
}
```
`tomador.municipio_ibge`/`cep` soltos só vão pra DPS junto com `endereco` (fallback).
Header `Idempotency-Key` (ou `idempotency_key` no corpo) — única por empresa; reenvio devolve a nota existente.
`servico.ibs_cbs` (opcional, #296) — `cst` (3 dígitos), `codigo_classificacao_tributaria` (6), `codigo_indicador_operacao` (6)
e `consumo_pessoal` (bool → `indFinal`). Vale só pra nota e prevalece, campo a campo, sobre o padrão da empresa
(`empresas.ibscbs_*_padrao`). Depois da fusão: três códigos → grupo `<IBSCBS>` na DPS; nenhum → DPS sem o grupo.
Fica dentro de `servico` porque a recorrência só grava `servico` e `tomador`.

### Response de emissão (síncrona na maioria dos casos)
| HTTP | `status` | Quando |
|---|---|---|
| 201 | AUTORIZADA | Receita autorizou na hora (`chave_acesso` no corpo) |
| 202 | PROCESSANDO | Receita não respondeu — resultado via webhook/poller |
| 422 | REJEITADA | `error: RECEITA_REJECTION` + `nota_id`, `erro_codigo`, `erro_descricao` |
| 422 | — | `IBS_CBS_CONFIGURACAO_INVALIDA` — padrão de IBS/CBS da empresa incompleto/inválido (nada enviado, número da DPS não consumido) |
| 200 | qualquer | Replay de `Idempotency-Key` já usada (`Idempotent-Replayed: true`) |
| 409 | — | `IDEMPOTENCY_KEY_CONFLICT` |

Chaves `sk_test_` do `/cadastro/dev` (sem empresa) são atendidas pelo **sandbox** (notas simuladas, isoladas por chave, 300 req/h); fora de `/v1/nfse` recebem 403.

### Payload do webhook entregue
```json
{
  "event": "nfse.autorizada",
  "nota_id": "uuid",
  "status": "AUTORIZADA",
  "numero_nfse": "000123",
  "codigo_verificacao": "ABC12345",
  "pdf_url": "https://api.emitirnotafacil.com.br/v1/nfse/uuid/pdf",
  "xml_url": "https://api.emitirnotafacil.com.br/v1/nfse/uuid/xml",
  "emitida_em": "2026-04-26T14:30:00Z",
  "signature": "sha256=<hmac-hex>"
}
```

---

## 6. VARIÁVEIS DE AMBIENTE

### API Go (Railway)
```bash
# App
APP_ENV=production          # development | staging | production
PORT=8080
LOG_LEVEL=info

# Supabase
DATABASE_URL=postgresql://postgres.[ref]:[pwd]@aws-0-sa-east-1.pooler.supabase.com:6543/postgres
SUPABASE_SERVICE_ROLE_KEY=eyJ...

# Redis (Railway add-on — injetado automaticamente)
REDIS_URL=redis://...

# RabbitMQ (CloudAMQP)
RABBITMQ_URL=amqps://user:pass@broker.cloudamqp.com/vhost

# Webhook
WEBHOOK_HMAC_SECRET=<random-hex-64>   # openssl rand -hex 32

# URLs públicas / e-mail
API_BASE_URL=https://api.emitirnotafacil.com.br          # usado nos links pdf_url/xml_url dos webhooks
APP_SITE_URL=https://www.emitirnotafacil.com.br          # site e painel: links dos e-mails e volta do Stripe (padrão: este endereço)
EMAIL_FROM=NotaFácil <noreply@emitirnotafacil.com.br>    # domínio autenticado no Brevo (SPF+DKIM+DMARC)

# Certificados A1 (tabela cert_secrets) e fila de e-mails cifrada
CERT_MASTER_KEY=<32 bytes em base64>   # openssl rand -base64 32 — nunca commitar

# Stripe
STRIPE_SECRET_KEY=sk_live_...
STRIPE_WEBHOOK_SECRET=whsec_...
STRIPE_PRICE_STARTER=price_...
STRIPE_PRICE_BASIC=price_...
STRIPE_PRICE_PRO=price_...
STRIPE_PRICE_BUSINESS=price_...

# Receita Federal
# NFS-e Nacional v1.01 (descoberto 2026-05-21 — o URL antigo /recepcionar-lote-rps/v1 retorna 404).
RECEITA_API_URL=https://sefin.nfse.gov.br/SefinNacional

# Armazenamento fiscal (STOR-01)
# XMLs/PDFs vão para o Supabase Storage (bucket configurado em internal/config).
# S3_BUCKET_NOTAS/AWS_* só valem como fallback legado; a conta AWS foi encerrada em 03/11/2026.
```

### Dashboard Next.js (Vercel)
```bash
NEXT_PUBLIC_API_URL=https://api.emitirnotafacil.com.br
NEXT_PUBLIC_SUPABASE_URL=https://xxx.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=eyJ...
NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_live_...
```

### Local (desenvolvimento)
```bash
APP_ENV=development
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres  # Supabase local
SUPABASE_SERVICE_ROLE_KEY=eyJ...                                       # supabase status
REDIS_URL=redis://localhost:6379
RABBITMQ_URL=amqp://guest:guest@localhost:5672/
RECEITA_API_URL=https://sefin.producaorestrita.nfse.gov.br/API/SefinNacional   # homologação
S3_BUCKET_NOTAS=nota-mei-gateway-fiscal-dev                            # bucket local/dev (ou usar NoopStore)
WEBHOOK_HMAC_SECRET=dev-local-secret                                   # qualquer valor
STRIPE_SECRET_KEY=sk_test_...
STRIPE_WEBHOOK_SECRET=whsec_...  # gerado pelo stripe CLI
```

---

## 7. IDENTIDADE VISUAL

### Paleta de cores (design tokens)
```css
/* Brand */
--cyan-500: #00E8FF;   /* Principal: CTAs, links, destaques */
--navy-900: #0A0F1E;   /* Background geral */
--navy-700: #142035;   /* Cards */
--navy-600: #1E3050;   /* Bordas */

/* Texto */
--text-1: #EEF4FF;     /* Títulos */
--text-2: #8AA0B8;     /* Body */
--text-brand: #00E8FF; /* Destaque cyan */

/* Status de nota */
--success: #00C85A;    /* AUTORIZADA */
--warning: #F0B414;    /* PROCESSANDO */
--error:   #FF3232;    /* REJEITADA */
--neutral: #6473A0;    /* CANCELADA */
--upgrade: #7C6FFF;    /* upgrade de plano */
```

### Tipografia
```
Display / Títulos : Outfit 800 (peso extra-bold)
Corpo / Interface : Inter (regular, medium)
Código / Mono     : DM Mono
```

### Logos disponíveis em `apps/web/public/brand/`
```
logo-marca.svg              — símbolo isolado (hexágono + S)
logo-horizontal-dark.svg    — logo completo fundo escuro
logo-horizontal-light.svg   — logo completo fundo claro
logo-vertical.png           — logo vertical
favicon-32x32.png           — favicon
apple-touch-icon-180.png    — iOS icon
```

### Ícones de status (usar nos badges)
```
status-autorizada.png   → #00C85A (verde)
status-processando.png  → #F0B414 (amarelo, animar pulse)
status-rejeitada.png    → #FF3232 (vermelho)
status-cancelada.png    → #6473A0 (cinza)
```

---

## 8. ORDEM DE EXECUÇÃO (caminho crítico)

```
✅ PLAT-01                    Supabase produção · ref pzjvgtwnstfyangfwdom (sa-east-1)
✅ PLAT-02, INF-01–04         infra base (Docker, CI/CD, middlewares)
✅ PLAT-03–05                 Railway: API prod + staging + Worker + Redis + RabbitMQ
✅ PLAT-07                    Vercel: projeto nota-mei-gateway-web ativo
✅ INF-05–08                  logger, metrics, recovery, GitHub Actions
✅ AUTH-01–04, AUTH-06        API Keys, middleware, cert provider AWS, registro MEI
✅ STR-01                     Stripe produtos/preços configurados (modo test)
✅ STR-02–05                  Stripe checkout, webhooks, billing guard, metered
✅ DOC-01–06                  RPS builder, XMLDSig, NBS validator, ISS lookup
✅ NFS-01–05                  adapter Receita, nota repository, poller
✅ BIL-03–06                  guard, usage, renovação, portal
✅ WBK-01–04                  publisher, consumer, requeuer
✅ API-01–08                  todos os handlers REST
✅ DASH-01–08                 dashboard, landing, ondas FE completas, WCAG, mobile
✅ QA-02–05                   testes unitários, k6, Postman, deploy checklist
✅ SDK-01–08                  OpenAPI, sandbox, Node.js, Python, WooCommerce, Zapier, Google Sheets, portal

✅ STOR-01 (#126)             Arquivamento fiscal 5 anos — pkg/storage S3Store+NoopStore, migration, lifecycle
✅ S3 bucket                  nota-mei-gateway-fiscal criado (sa-east-1), SSE-AES256,
                              lifecycle 5a aplicado, IAM S3 policy no user nota-mei-gateway-api
✅ SCALE-01                   Concorrência para milhares de requisições simultâneas:
                              · RPS atômico via rps_sequences (INSERT ON CONFLICT DO UPDATE)
                              · Poller: lock Redis por nota "nfs:poll:{id}" TTL 2min + guard DB
                              · Requeuer: lock Redis global "wbk:requeue:lock" TTL 10min
                              · GetOrCreateEmissaoMensal: upsert single round-trip
                              · Autorizar/Rejeitar: WHERE status='PROCESSANDO' guard
                              migration 20260504000002_rps_sequences.sql aplicada em prod
✅ DNS                        emitirnotafacil.com.br totalmente configurado (2026-05-04)
                              A @ → 64.29.17.1 + 76.76.21.21 | CNAME www → c4ed91af802cfdc8.vercel-dns-017.com
                              (2026-11-14: era um A único, 216.198.79.1, que parou de responder
                              e derrubou o endereço sem www — #286. Zona no Registro.br, sem API.)
                              CNAME api → tay2rr7t.up.railway.app (Railway proxy)
                              TXT _railway-verify.api → token de verificação Railway
                              SSL Vercel ativo · API Railway 200 OK · todos os domínios online
✅ Vercel env vars            NEXT_PUBLIC_SUPABASE_ANON_KEY + NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY configurados
✅ supabase db push           4 migrations aplicadas em prod (templates, recorrências, STOR-01, SCALE-01)
✅ Light theme (PR #145)      light-first + dark mode toggle — mergeado em main (2026-05-04)
✅ API Keys dashboard (#146)  página /api-keys com create/revoke modal, quota progress, sk_live_/sk_test_
✅ Frontend tasks (#147)      status page, webhooks config, notification bell, SEO/schema.org, sandbox rewrite
✅ CSS fix (9abb6c9)          Tailwind utility classes agora geradas corretamente no Vercel
                              Causa: webpack cache do Vercel preservava CSS de 9KB sem classes
                              Fix: absolute paths com path.join(__dirname) no tailwind.config.ts
                              burstou o cache — CSS agora ~230KB com todas as utilities
✅ P0 roadmap (a401410)       Landing bifurcada em dois produtos (Nota Fácil MEI + Nota MEI Gateway)
                              · Hero: dois cards com escolha de público (MEI → /mei, Dev → /api)
                              · Contadores corrigidos: SSR renderiza valor final (< 3s, 99.9%, 5000+)
                              · UrgencyBanner: faixa âmbar sobre obrigatoriedade NFS-e 2026, dismissível
                              · Stack técnica removida da home root (Supabase/Railway/AWS/etc.)
✅ Stripe live keys           sk_live_ + pk_live_ + whsec_ + 5 price IDs live configurados (2026-05-06)
                              produtos/preços criados via stripe_provision.js, aplicados no Railway
✅ ME-EP3 (#213)              ISS multi-município NFS-e Nacional — squash merge main (2026-06-08)
                              · migration 20260608000001_municipios_iss.sql aplicada em prod
                              · municipios_nfse + iss_aliquotas (10 municípios seed + Manaus NBS)
                              · ISSLookup: GetAliquota(ctx) + MunicipioAtivo(ctx) com Redis 30d/24h
                              · DBMunicipioLister + GET /v1/municipios reescrito (nome/uf/nbs_mapeadas)
                              · cmd/jobs/update_municipios.go — job mensal NFS-e Nacional
✅ ME-EP6 (#220)              Billing placeholder ME — trial ilimitado, plano limit, IP whitelist
                              · migration 20260615000001_billing_me.sql aplicada em prod
                              · BillingGuard.Check: trial bypass → Redis 5min → plano limit
                              · ErrPlanLimitReached + Guard.WithRepository + InvalidateEmpresa
                              · GetEmpresaBillingInfo + GetPlano (fallback Trial por tipo_empresa)
                              · middleware.IPWhitelist + ADMIN_ALLOWED_IPS env var
                              · 13 novos testes unitários (guard_check_test + ip_whitelist_test)
✅ Supabase db push           22 migrations aplicadas em prod (2026-06-15) — billing_me incluída

✅ NFS-E-NAC (2026-05-21)     🏆 MIGRAÇÃO COMPLETA NFS-e NACIONAL v1.01 — primeira nota
                              emitida + cancelada em prod com cert ICP-Brasil real.
                              · URL real descoberto: https://sefin.nfse.gov.br/SefinNacional/nfse
                                (o /m/app/api/recepcionar-lote-rps/v1 hardcoded retornava 404)
                              · Wire format: gzip + base64 + JSON {dpsXmlGZipB64}
                              · mTLS com tls.RenegotiateOnceAsClient (IIS exige)
                              · XMLDSig migrado para RSA-SHA256 (era RSA-SHA1)
                              · DPS XML v1.01 (XSD oficial 2026-02-09, em docs/nfse-schemas/)
                                rewrite completo de dps_types.go + dps_builder.go
                              · CRegTribMEI=4, opSimpNac=2 para MEI
                              · MEI não envia pAliq (E0600), pTotTribSN (E0710), xNome/email (E0121)
                              · cTribNac = 6 dígitos LC116/2003 (validados: 010101, 010701, 140101)
                              · Cancelamento via evento e101101 em POST /nfse/{chave}/eventos
                                · BuildCancelamentoEvent (pedRegEvento_v1.01.xsd)
                                · TSIdPedRegEvt = "PRE" + chave(50) + tipoEvento(6) = 59 chars
                                · Parser aceita "erro" (singular, eventos) E "erros" (plural, DPS)
                                · Propaga "complemento" do response (XSD field hint)
                              · Hybrid auth (API key + JWT Supabase) em /v1/auth/certificate
                              · sslmate/go-pkcs12 (ICP-Brasil PFX com cadeia 3+ bags)
                              · loadNotaForOwner unificado (FindByIDForEmpresa + fallback FindByID)
                              · Roteamento MEI → emitirNotaME (todos usam DPS path)
                              · Email templates NotaFácil aplicados via Management API
                              Formato da chave de acesso (exemplo fictício):
                                35503082211222333000181000000000000126051234567893

✅ DANFSE-PDF (2026-05-21)     GET /v1/nfse/:id/pdf
                              · adn.nfse.gov.br/danfse retorna 502 (serviço indisponível)
                              · FetchDANFSE() via mTLS + RenegotiateOnceAsClient pronto
                                pra quando Receita ativar (sem mudança de código)
                              · Fallback automático: 307 → https://www.nfse.gov.br/consultapublica
                                ?chaveAcesso={chave} — funciona pra AUTORIZADA e CANCELADA
✅ ME-SUBST (2026-05-21)       POST /v1/nfse/:id/substituir via evento e105102
                              · BuildSubstituicaoEvent (pedRegEvento + TE105102)
                              · 2-step: (1) emit nova DPS com <subst><chSubstda>;
                                (2) POST /nfse/{chave_original}/eventos com chSubstituta
                              · TSIdPedRegEvt = "PRE" + chave(50) + 105102 = 59 chars
                              · TSCodJustSubst codes: 01..05 | 99 (default 99=Outros)
                              · Disponível para MEI/ME/EPP (sem restrição de tipo)
                              · MEI/ME/EPP/LP/LR: cancela original + emite nova autorizada
✅ REC-EMISSOR (2026-05-21)    recorrencia/real_emissor.go substitui NoopEmissor
                              · scheduler tick(1h) chama RealEmissor.EmitirNota
                              · Reusa pipeline DPS: dpsBuilder + signer + EnviarNFSeNacional
                              · Fallback para NoopEmissor quando certProv nil (dev)
✅ QA-01 (2026-05-21)          Staging configurado para homologação
                              · Railway api-staging:
                                APP_ENV=staging
                                RECEITA_API_URL=https://sefin.producaorestrita.nfse.gov.br/API/SefinNacional
                              · document.SetTpAmb(2) ativado quando APP_ENV != production
                              · E2E tests contra homologação ainda dependem de cert A1 hom separado
✅ INTEGRADOR (2026-09-30)     Pacote de correções pra quem integra a API — validado em prod
                              · REJEITADA → 422 RECEITA_REJECTION (era 202) — c212076
                              · Idempotency-Key com replay real + índice (empresa_id, key)
                                migration 20260930000001 aplicada em prod — c212076/97acc67
                              · tomador.endereco → <end><endNac> na DPS — c212076
                              · Chave sk_test_ do /cadastro/dev → sandbox (dava 401 sempre),
                                notas do sandbox isoladas por chave — 3429b44
                              · /cadastro/dev: createUser sem senha (política Supabase) — 3e4f083
                              · Navbar dropdown Gateway API, /opengraph-image (Satori),
                                dashboard/link público tratam rejeição, SDKs node/python/sheets
                              · Build Vercel: overrides eslint-config-next = lockfile — b67e3cd
                              · Testes Go: rodar em Docker (Smart App Control bloqueia go test)
🟡 IBS-CBS (#296, 2026-11-24)  Grupo <IBSCBS> na DPS v1.01 — código em prod (#297), NÃO validado na Sefin
                              · Tipo TCRTCInfoIBSCBS, último filho de <infDPS>; sai só com CST + cClassTrib + cIndOp
                              · Por nota: servico.ibs_cbs · por empresa: empresas.ibscbs_*_padrao
                              · document.ValidateIBSCBS roda antes da cota e do NextNumeroDPS
                                (emissão, substituição, recorrência)
                              · Sem classificação a DPS é byte a byte a de antes (golden em testdata/)
                              · ✅ migration 20261123000001_empresas_ibscbs.sql aplicada em prod (2026-11-25);
                                nenhuma empresa com padrão preenchido ainda
                              · FindEmpresa lê e.ibscbs_* direto desde o PR #300 (antes era via to_jsonb,
                                pra funcionar sem a migration); banco sem a migration quebra a autenticação
                              · ⏳ Falta: nota real em produção restrita, tela de configuração da empresa,
                                campos da NT 009 (regApIBSCBSSN, cAtvSN), leitura do retorno, DANFSE
```

---

## 9. CONVENÇÕES DE CÓDIGO

### Go
```go
// Erros: sempre usar sentinel errors tipados
type ErrNotFound struct{ Resource string }
func (e ErrNotFound) Error() string { return fmt.Sprintf("%s not found", e.Resource) }

// Context: sempre propagar
func (s *Service) EmitirNota(ctx context.Context, req EmissaoRequest) (*Nota, error)

// Logging: sempre usar zerolog com campos estruturados
log.Ctx(ctx).Info().
    Str("mei_id", meiID).
    Str("nota_id", notaID).
    Msg("nota enviada para Receita")

// Nunca usar panic fora do startup
// Nunca usar init() para lógica de negócio
// Sempre fechar recursos com defer
```

### HTTP responses (Fiber)
```go
// Sucesso
return c.Status(fiber.StatusCreated).JSON(fiber.Map{
    "nota_id": nota.ID,
    "status":  nota.Status,
})

// Erro — sempre usar este formato
return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{
    "error":      "VALIDATION_ERROR",
    "message":    "campos inválidos",
    "fields":     erros,     // []FieldError
    "request_id": c.Locals("request_id"),
})
```

### Códigos de erro padronizados
```
INVALID_API_KEY        → 401
PLAN_LIMIT_REACHED     → 402
FORBIDDEN              → 403
NOT_FOUND              → 404
ALREADY_CANCELLED      → 409
VALIDATION_ERROR       → 422
RECEITA_REJECTION      → 422
IBS_CBS_CONFIGURACAO_INVALIDA → 422
INTERNAL_ERROR         → 500
```

### Next.js
```typescript
// Sempre usar Server Components quando possível
// Client Components: apenas quando necessário (interatividade)
// Buscar dados no servidor — nunca expor service role key no cliente
// Usar Supabase createServerClient() em Server Components
// Usar Supabase createBrowserClient() em Client Components
```

---

## 10. COMANDOS ÚTEIS

```bash
# Desenvolvimento local
make dev                    # sobe API Go + Supabase local + Redis

# Banco
supabase start              # inicia Supabase local
supabase db reset           # aplica migrations + seed do zero
supabase db push            # aplica migrations em produção
supabase migration new nome # cria nova migration

# API Go
cd apps/api
go build ./...              # compila
go test ./...               # testa
go vet ./...                # analisa
golangci-lint run           # lint completo

# OpenAPI
npm run openapi:lint         # valida docs/openapi.yaml com @redocly/cli
npm run openapi:types        # gera apps/web/lib/api-types.ts via openapi-typescript

# Stripe (desenvolvimento)
stripe listen --forward-to localhost:8080/v1/webhooks/stripe

# Railway
railway up                  # deploy manual
railway logs                # logs em tempo real
railway rollback            # reverter último deploy

# Vercel
vercel dev                  # ambiente local Next.js
vercel --prod               # deploy manual produção
```

---

## 10-bis. POLÍTICA DE DEPLOY — pacotes batched (economia Railway+Vercel)

> **Razão**: Railway cobra por build minutes + tempo de container; Vercel Hobby tem cota de 100 build minutes/mês. Cada `git push origin main` dispara rebuild. Otimizar = poupar dinheiro real.

### Como o filtro funciona (já configurado)

| Local | Mecanismo |
|---|---|
| **Vercel** (`apps/web/vercel.json`) | `ignoreCommand: bash .vercel-ignore-build.sh` — skippa build se nenhum arquivo de `apps/web/`, `packages/`, `docs/openapi.yaml`, `package*.json`, `turbo.json` mudou |
| **Railway API** (configuração no painel do serviço `api`) | `watchPatterns` = `apps/api/**`, `Dockerfile`, `go.mod`, `go.sum`, `railway.toml` — só rebuilda quando código Go ou Dockerfile mudou |
| **GitHub Actions** (`.github/workflows/deploy.yml`) | `on.push.paths` com a mesma lista dos `watchPatterns` — o `railway up` do workflow só roda quando a API mudou (nos outros pushes o Railway já o marcava como SKIPPED; o filtro só evita rodar o job à toa) |
| **Railway Worker** (`apps/api/railway.worker.toml`) | `watchPatterns = ["apps/api/**", "Dockerfile"]` (desde 2026-11-14) — só rebuilda quando muda o que entra na imagem. Antes não tinha filtro e o worker era redeployado em TODO push na `main`. Se o histórico do Railway mostrar o worker deployando em push só de docs/web, o filtro não pegou: conferir a configuração do serviço. Os valores do arquivo também estão gravados no painel |
| **IndexNow** (`.github/workflows/indexnow.yml`) | `on.push.paths` com a lista do `.vercel-ignore-build.sh` — só notifica buscadores quando o site foi publicado |

### Configuração dos serviços no Railway

O Railway deixa de ler `railway*.toml` em 01/01/2027, então os valores moram no painel de cada serviço.
O `railway.toml` da raiz já foi removido. O `worker` **ainda lê `apps/api/railway.worker.toml` até
01/01/2027**, e o arquivo vence o painel: mudar o painel do worker antes disso não tem efeito. Não edite
o arquivo nem limpe o caminho dele no serviço. Mudou algo no painel? Atualize esta tabela.

| Campo | `api` | `worker` |
|---|---|---|
| Builder | `RAILPACK` | `RAILPACK` |
| Dockerfile Path | `Dockerfile` (raiz do repositório) | `Dockerfile` (raiz do repositório) |
| Root Directory | vazio | vazio |
| Start Command | `./server` | `./worker` |
| Healthcheck Path | `/v1/health` (timeout 30 s) | nenhum (não abre porta HTTP) |
| Watch Paths | `apps/api/**`, `Dockerfile`, `go.mod`, `go.sum`, `railway.toml` | `apps/api/**`, `Dockerfile` |
| Restart Policy | On Failure, 3 tentativas | On Failure, 5 tentativas |
| Réplicas | 1 | 1 |

O Builder aparece como `RAILPACK` porque o painel não aceita gravar `DOCKERFILE`. O build usa o
`Dockerfile` pelo Dockerfile Path gravado. No primeiro deploy sem arquivo de config, confirme no log do
build que foi o `Dockerfile`.

Depois de um deploy, o log do worker precisa ter `webhook worker iniciado`; o da API, `servidor iniciado`.
Até 01/01/2027, o worker sem caminho de config e com um commit que tenha `railway.toml` na raiz sobe como
API, porque aquele arquivo manda `./server`. Sem health check, o deploy fica como sucesso e param webhooks,
acompanhamento de notas e cobrança. Se o caminho do worker estiver limpo antes dessa data, isso acontece com:

- Redeploy, rollback ou troca de variável sobre uma publicação anterior à remoção do arquivo;
- reversão da PR #408, que traz o `railway.toml` de volta, seguida de um push em `apps/api/`;
- `railway up --service worker` a partir de um checkout antigo.

### Resultado prático

| Commit muda… | Vercel builda? | Railway builda? |
|---|---|---|
| `apps/web/**` (React/Next.js) | ✅ sim | ⛔ skip |
| `apps/api/**` (Go) | ⛔ skip | ✅ sim |
| `docs/**`, `memory/**`, `*.md` | ⛔ skip | ⛔ skip |
| `supabase/migrations/**` | ⛔ skip | ⛔ skip (rodar `supabase db push` manual) |
| `apps/web/vercel.json` | ✅ sim | ⛔ skip |

### Convenções de commit pra Claude e devs

1. **Acumule mudanças antes de pushar.** Em vez de 5 pushes/dia, faça 1. Cada push é um billing event.
2. **Separe commits por área.** `docs:` e `chore(memory)` em commits dedicados — assim mesmo se você pushar, os filtros skipam ambos.
3. **NÃO misture** `apps/api` + `apps/web` no mesmo commit a menos que seja necessário (ambos rebuildarão).
4. **Migrations aplicam-se manualmente** via `supabase db push` — não dependem de deploy.
5. **Antes de `git push`**, pergunte ao Chris se quer aguardar mais alguma mudança pra entrar no mesmo pacote.

### Bypass de emergência

Se precisar forçar build (ex: env var nova no Vercel + redeploy):
- **Vercel**: `vercel --prod --force` (CLI) ou Redeploy no Dashboard
- **Railway**: `railway up` (CLI) ou Redeploy no Dashboard

---

## 11. SEGURANÇA — REGRAS INEGOCIÁVEIS

1. **Certificado A1 nunca em texto puro** — cifrado em `cert_secrets` (AES-256-GCM, chave `CERT_MASTER_KEY` fora do banco); aberto só em memória para assinar
2. **API Key real nunca no banco** — apenas SHA-256 do hash
3. **Service Role Key nunca no cliente** — apenas server-side
4. **Stripe Webhook** — sempre validar assinatura com `stripe.ConstructEvent`
5. **RLS habilitado em todas as tabelas** — sem exceção
6. **Variáveis de ambiente** — nunca hardcoded, nunca commitadas
7. **Logs** — nunca logar certificados, senhas ou chaves privadas
8. **MEI isolamento** — todo endpoint que retorna dados filtra por `mei_id` do contexto

---

## 12. LINKS ÚTEIS

| Recurso | URL |
|---|---|
| Repositório | https://github.com/christopheScantelbury/nota-mei-gateway |
| **API produção (Railway)** | https://api-production-73b1.up.railway.app |
| **Dashboard (Vercel)** | https://nota-mei-gateway-web.vercel.app |
| **API domínio custom** | https://api.emitirnotafacil.com.br ✅ |
| Supabase Dashboard | https://supabase.com/dashboard/project/pzjvgtwnstfyangfwdom |
| Railway Dashboard | https://railway.app/project/25988fa0-9393-462f-b57e-8780f2ca138e |
| Vercel Dashboard | https://vercel.com/dashboard |
| Stripe Dashboard | https://dashboard.stripe.com |
| NFS-e Nacional Docs | https://www.nfse.gov.br/m/app/api |
| Schema ABRASF | https://www.nfse.gov.br/downloads/schemas |

---

## 13. ESTADO ATUAL
> Última atualização: 2026-09-30 · branch `main` · commit `3429b44` · Deploy ✅ · última migration `20260930000001`
>
> **🏆 Marcos:** primeira NFS-e Nacional emitida e cancelada em produção com cert ICP-Brasil real.
> Todas as funcionalidades core operacionais (emissão · cancelamento via evento e101101 ·
> substituição via e105102 · recorrências com RealEmissor · DANFSE via consulta pública).
> Chave de acesso (exemplo fictício, 50 dígitos): `35503082211222333000181000000000000126051234567893`

### Código — 100% concluído

| Épico | Status | Arquivos principais |
|---|---|---|
| **AUTH** | ✅ | `internal/auth/`, `internal/handler/register.go`, `apps/web/app/(onboarding)/` |
| **DOC** | ✅ | `internal/document/rps.go`, `xmldsig.go`, `nbs_validator.go`, `iss_lookup.go` |
| **NFS-e** | ✅ | `internal/nfse/adapter.go`, `nota_repository.go`, `poller.go` |
| **BILLING** | ✅ | `internal/billing/guard.go`, `repository.go` |
| **STRIPE** | ✅ | `internal/handler/billing.go`, `stripe_webhook.go`, `pkg/stripe/client.go` |
| **WEBHOOK** | ✅ | `internal/webhook/publisher.go`, `consumer.go`, `requeuer.go` |
| **API** | ✅ | `internal/handler/nfse.go`, `billing.go`, `template.go`, `recorrencia.go` |
| **DASHBOARD** | ✅ | `apps/web/app/(dashboard)/` — ondas 1–8 completas |
| **LANDING** | ✅ | `apps/web/app/(landing)/` |
| **QA** | ✅ | `internal/**/*_test.go`, `docs/load-test.js`, `docs/postman-collection.json` |
| **SDK** | ✅ | `packages/sdk-node/`, `sdk-python/`, `sdk-woo/`, `sdk-zapier/`, `sdk-sheets/` |

### Infraestrutura — provisionada

| Serviço | Status | Referência |
|---|---|---|
| **Supabase** (prod) | ✅ | `pzjvgtwnstfyangfwdom` · sa-east-1 |
| **Railway — API prod** | ✅ | `fc34b8ba` · `api-production-73b1.up.railway.app` |
| **Railway — API staging** | ✅ | `38dfefba` |
| **Railway — Worker** | ✅ | `33e66172` |
| **Railway — Redis** | ✅ | `a8d1d6bb` |
| **Railway — RabbitMQ** | ✅ | `15f5b32f` |
| **Vercel** | ✅ | `prj_je9YLMwvbwGoZe6a4mbDvfV2f4ts` · `nota-mei-gateway-web.vercel.app` |
| **AWS** | ⛔ encerrada 03/11/2026 | certificados migraram para `cert_secrets`; arquivos para o Supabase Storage |
| **Stripe (test mode)** | ✅ | 4 produtos + webhook `we_1TT2gXHImHeWw3ex19ytZ8gs` |
| **GitHub Secrets** | ✅ | `RAILWAY_TOKEN`, `VERCEL_TOKEN`, `VERCEL_PROJECT_ID`, `STRIPE_*` (7 secrets) |

### Pendências operacionais (sem código — apenas configuração)

```
✅ DNS          emitirnotafacil.com.br totalmente configurado (2026-05-04)
                A @ → 64.29.17.1 + 76.76.21.21 (desde 2026-11-14, #286) | CNAME www → c4ed91af802cfdc8.vercel-dns-017.com
                CNAME api → api-production-73b1.up.railway.app (Railway custom domain ativo)

✅ Supabase     supabase db push concluído — todas as 20 migrations aplicadas (2026-05-06)

⏳ Vercel       Adicionar no projeto as env vars que faltam:
                  NEXT_PUBLIC_SUPABASE_ANON_KEY=eyJhbGci...   (do ACESSOS.local.md)
                  NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_...

⏳ Stripe       Criar chaves live (sk_live_ / pk_live_) quando pronto para produção
                Atualizar STRIPE_SECRET_KEY + STRIPE_PUBLISHABLE_KEY no Railway/Vercel

⏳ QA-01        Rodar E2E contra homologação da Receita Federal
```

### Pontos de atenção

1. **Domínio Railway** — URL atual é `api-production-73b1.up.railway.app`. O `NEXT_PUBLIC_API_URL`
   no Vercel aponta para `api.emitirnotafacil.com.br` (custom domain). Enquanto o CNAME não
   estiver configurado, o dashboard não consegue chamar a API em produção.

2. **Supabase anon key** — está disponível em `ACESSOS.local.md`. Após `supabase db push`,
   configurar `NEXT_PUBLIC_SUPABASE_ANON_KEY` no Vercel e `SUPABASE_SERVICE_ROLE_KEY` no Railway.

3. **Stripe metered billing** — `reportOverageIfNeeded()` em `nfse.go` usa os price IDs de test
   (`price_1TT2g*`). Ao criar live prices, atualizar `STRIPE_PRICE_STARTER/BASIC/PRO/BUSINESS` no Railway.

4. **Cert A1** — `pkg/cert/provider.go` usa `NoopSigner` em `development`, `XMLDSigSigner` em
   `production` (carrega de `cert_secrets` via `DBProvider`, cifrado com `CERT_MASTER_KEY`).

5. **BillingGuard cache** — Redis TTL 5 min, invalidado pelos webhooks Stripe. O webhook secret
   está configurado no Railway como variável de ambiente `STRIPE_WEBHOOK_SECRET`.

6. **STOR-01 (#126)** — desde 03/11/2026 os XMLs/PDFs vão para o Supabase Storage (o S3 saiu com a
   conta AWS); fallback para PostgreSQL se o Storage falhar.

7. **SCALE-01 — ✅ implementado** — Aplicação segura para múltiplas instâncias horizontais:
   RPS atômico (`rps_sequences`), per-nota Redis lock no Poller, global lock no Requeuer,
   guards de status no DB. Migration aplicada em prod, deploy via CI/CD (push main).

8. **Região dos servidores** — o banco (Supabase) fica em São Paulo (sa-east-1), mas a API e o
   worker no Railway rodam em `us-west2` (EUA). Não escrever em texto público que os dados
   ficam só no Brasil.
