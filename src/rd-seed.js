require('dotenv').config()
const axios = require('axios')
const supabase = require('./supabase')

const sleep = ms => new Promise(r => setTimeout(r, ms))

// ── AUTH ──────────────────────────────────────────────────────
let accessToken = process.env.RD_ACCESS_TOKEN

async function refreshToken() {
  console.log('[rd] Renovando access token...')
  const { data } = await axios.post('https://api.rd.services/auth/token', {
    client_id:     process.env.RD_CLIENT_ID,
    client_secret: process.env.RD_CLIENT_SECRET,
    grant_type:    'refresh_token',
    refresh_token: process.env.RD_REFRESH_TOKEN
  })
  accessToken = data.access_token
  console.log('[rd] Token renovado!')
  return accessToken
}

function rdApi() {
  return axios.create({
    baseURL: 'https://api.rd.services',
    headers: { Authorization: `Bearer ${accessToken}` },
    timeout: 60000
  })
}

// ── RETRY ─────────────────────────────────────────────────────
async function comRetry(fn, label) {
  let tentativa = 1
  while (true) {
    try {
      return await fn()
    } catch (err) {
      const status = err.response?.status || 0
      if (status === 401) {
        console.warn('[rd] Token expirado, renovando...')
        await refreshToken()
        continue
      }
      if (status === 429) {
        const espera = parseInt(err.response?.headers?.['retry-after'] || '60')
        console.warn(`[rd] Rate limit — aguardando ${espera}s`)
        await sleep(espera * 1000)
        continue
      }
      if (status === 404) {
        console.warn(`[skip] ${label} — 404, pulando`)
        return null
      }
      const espera = Math.min(tentativa * 15000, 120000)
      console.warn(`[retry] ${label} — tentativa ${tentativa}: ${err.message}`)
      await sleep(espera)
      tentativa++
    }
  }
}

// ── CHECKPOINT ────────────────────────────────────────────────
async function salvarCheckpoint(etapa, extra = {}) {
  await supabase.from('nuvem_webhook_logs').upsert({
    event:       'rd_seed_checkpoint',
    payload:     { etapa, ...extra },
    status:      'running',
    error_msg:   null,
    resource_id: null,
    received_at: new Date().toISOString()
  }, { onConflict: 'event' })
}

async function lerCheckpoint() {
  try {
    const { data } = await supabase
      .from('nuvem_webhook_logs')
      .select('payload')
      .eq('event', 'rd_seed_checkpoint')
      .single()
    return data?.payload || null
  } catch { return null }
}

async function limparCheckpoint() {
  await supabase.from('nuvem_webhook_logs')
    .delete().eq('event', 'rd_seed_checkpoint')
}

// ── CONTATOS ──────────────────────────────────────────────────
async function syncContatos(cursorInicial) {
  let cursor = cursorInicial || null
  let total = 0
  console.log('\n[rd] Contatos — iniciando...')

  while (true) {
    const params = { page_size: 100 }
    if (cursor) params.page = cursor

    const result = await comRetry(
      () => rdApi().get('/platform/contacts', { params }),
      'GET /contacts'
    )

    if (!result?.data?.contacts?.length) break

    const contatos = result.data.contacts.map(c => ({
      id:           c.uuid,
      email:        c.email,
      nome:         c.name,
      telefone:     c.personal_phone || c.mobile_phone,
      cidade:       c.city,
      estado:       c.state,
      pais:         c.country,
      cargo:        c.job_title,
      empresa:      c.company,
      origem:       c.traffic_source,
      lead_scoring: c.fit_score,
      interesse:    c.interest,
      convertido:   c.converted,
      oportunidade: c.opportunity,
      created_at:   c.created_at,
      updated_at:   c.updated_at
    }))

    const { error } = await supabase
      .from('rd_contatos')
      .upsert(contatos, { onConflict: 'id' })
    if (error) throw new Error(`[rd_contatos] ${error.message}`)

    total += contatos.length
    console.log(`[rd] Contatos — ${total} inseridos`)

    if (!result.data?.links?.next) break
    cursor = result.data.links.next
    await salvarCheckpoint('contatos', { cursor })
    await sleep(300)
  }

  console.log(`[rd] Contatos concluído: ${total}`)
}

// ── AUTOMAÇÕES ────────────────────────────────────────────────
async function syncAutomacoes() {
  console.log('\n[rd] Automações — iniciando...')

  const result = await comRetry(
    () => rdApi().get('/marketing/automations'),
    'GET /automations'
  )

  if (!result?.data?.automations) return

  const automacoes = result.data.automations.map(a => ({
    id:         a.id,
    nome:       a.name,
    status:     a.status,
    created_at: a.created_at,
    updated_at: a.updated_at
  }))

  const { error } = await supabase
    .from('rd_automacoes')
    .upsert(automacoes, { onConflict: 'id' })
  if (error) throw new Error(`[rd_automacoes] ${error.message}`)

  console.log(`[rd] Automações: ${automacoes.length} inseridas`)

  for (const a of automacoes) {
    await syncEtapasAutomacao(a.id)
    await sleep(200)
  }
}

async function syncEtapasAutomacao(automacaoId) {
  const result = await comRetry(
    () => rdApi().get(`/marketing/automations/${automacaoId}`),
    `GET /automations/${automacaoId}`
  )

  if (!result?.data?.steps?.length) return

  const etapas = result.data.steps.map(s => ({
    id:           s.id,
    automacao_id: automacaoId,
    nome:         s.name,
    tipo:         s.type,
    ordem:        s.order,
    canal:        s.type?.toLowerCase().includes('whatsapp') ? 'whatsapp' : 'email'
  }))

  const { error } = await supabase
    .from('rd_etapas_automacao')
    .upsert(etapas, { onConflict: 'id' })
  if (error) console.warn(`[rd_etapas] ${error.message}`)
}

// ── CAMPANHAS DE EMAIL ────────────────────────────────────────
async function syncCampanhas() {
  console.log('\n[rd] Campanhas — iniciando...')
  let page = 1
  let total = 0

  while (true) {
    const result = await comRetry(
      () => rdApi().get('/marketing/emails', { params: { page, page_size: 50 } }),
      `GET /emails página ${page}`
    )

    if (!result?.data?.emails?.length) break

    const campanhas = result.data.emails.map(e => ({
      id:           e.id,
      nome:         e.name,
      assunto:      e.subject,
      status:       e.status,
      enviados:     e.stats?.sends || 0,
      aberturas:    e.stats?.opens || 0,
      cliques:      e.stats?.clicks || 0,
      descadastros: e.stats?.unsubscribes || 0,
      bounces:      e.stats?.bounces || 0,
      spam:         e.stats?.spam_reports || 0,
      created_at:   e.created_at,
      sent_at:      e.sent_at
    }))

    const { error } = await supabase
      .from('rd_campanhas_email')
      .upsert(campanhas, { onConflict: 'id' })
    if (error) throw new Error(`[rd_campanhas] ${error.message}`)

    total += campanhas.length
    console.log(`[rd] Campanhas — página ${page} | ${total} inseridas`)

    if (result.data.emails.length < 50) break
    page++
    await sleep(300)
  }

  console.log(`[rd] Campanhas concluído: ${total}`)
}

// ── CONVERSÕES ────────────────────────────────────────────────
async function syncConversoes(cursorInicial) {
  let cursor = cursorInicial || null
  let total = 0
  console.log('\n[rd] Conversões — iniciando...')

  while (true) {
    const params = { page_size: 100 }
    if (cursor) params.page = cursor

    const result = await comRetry(
      () => rdApi().get('/platform/conversions', { params }),
      'GET /conversions'
    )

    if (!result?.data?.conversions?.length) break

    const conversoes = result.data.conversions.map(c => ({
      id:            c.id,
      contato_email: c.contact?.email,
      contato_id:    c.contact?.uuid,
      evento:        c.event_type,
      landing_page:  c.asset?.name,
      canal:         c.traffic_source,
      automacao_id:  c.automation?.id || null,
      etapa_id:      c.automation_step?.id || null,
      created_at:    c.created_at
    }))

    const { error } = await supabase
      .from('rd_conversoes')
      .upsert(conversoes, { onConflict: 'id' })
    if (error) throw new Error(`[rd_conversoes] ${error.message}`)

    total += conversoes.length
    console.log(`[rd] Conversões — ${total} inseridas`)

    if (!result.data?.links?.next) break
    cursor = result.data.links.next
    await salvarCheckpoint('conversoes', { cursor })
    await sleep(300)
  }

  console.log(`[rd] Conversões concluído: ${total}`)
}

// ── MÉTRICAS EMAIL ────────────────────────────────────────────
async function syncMetricasEmail() {
  console.log('\n[rd] Métricas de email — iniciando...')

  const { data: campanhas } = await supabase
    .from('rd_campanhas_email')
    .select('id')

  if (!campanhas?.length) {
    console.log('[rd] Nenhuma campanha encontrada, pulando métricas')
    return
  }

  let total = 0
  for (const camp of campanhas) {
    const result = await comRetry(
      () => rdApi().get(`/marketing/emails/${camp.id}/stats`),
      `GET /emails/${camp.id}/stats`
    )

    if (!result?.data) continue

    const s = result.data
    const { error } = await supabase
      .from('rd_metricas_email')
      .upsert({
        campanha_id:   camp.id,
        enviados:      s.sends || 0,
        entregues:     s.deliveries || 0,
        aberturas:     s.opens || 0,
        cliques:       s.clicks || 0,
        descadastros:  s.unsubscribes || 0,
        bounces:       s.bounces || 0,
        spam:          s.spam_reports || 0,
        taxa_abertura: s.open_rate || 0,
        taxa_clique:   s.click_rate || 0,
        updated_at:    new Date().toISOString()
      }, { onConflict: 'campanha_id' })

    if (error) console.warn(`[rd_metricas] ${error.message}`)
    total++
    await sleep(200)
  }

  console.log(`[rd] Métricas email concluído: ${total}`)
}

// ── EVENTOS WHATSAPP ──────────────────────────────────────────
async function syncEventosWhatsapp(cursorInicial) {
  let cursor = cursorInicial || null
  let total = 0
  console.log('\n[rd] Eventos WhatsApp — iniciando...')

  while (true) {
    const params = { page_size: 100, channel: 'whatsapp' }
    if (cursor) params.page = cursor

    const result = await comRetry(
      () => rdApi().get('/platform/events', { params }),
      'GET /events whatsapp'
    )

    if (!result?.data?.events?.length) break

    const eventos = result.data.events.map(e => ({
      id:            e.id,
      contato_email: e.contact?.email,
      contato_id:    e.contact?.uuid,
      tipo:          e.type,
      automacao_id:  e.automation?.id || null,
      etapa_id:      e.automation_step?.id || null,
      canal:         'whatsapp',
      created_at:    e.created_at
    }))

    const { error } = await supabase
      .from('rd_eventos_whatsapp')
      .upsert(eventos, { onConflict: 'id' })
    if (error) throw new Error(`[rd_eventos_whatsapp] ${error.message}`)

    total += eventos.length
    console.log(`[rd] Eventos WhatsApp — ${total} inseridos`)

    if (!result.data?.links?.next) break
    cursor = result.data.links.next
    await salvarCheckpoint('whatsapp', { cursor })
    await sleep(300)
  }

  console.log(`[rd] Eventos WhatsApp concluído: ${total}`)
}

// ── MAIN ──────────────────────────────────────────────────────
async function run() {
  console.log('=== CARGA INICIAL RD STATION → SUPABASE ===\n')

  const checkpoint = await lerCheckpoint()
  if (checkpoint) {
    console.log(`[rd] Checkpoint: ${JSON.stringify(checkpoint)}`)
    console.log(`[rd] Retomando...\n`)
  }

  const etapaAtual  = checkpoint?.etapa  || 'contatos'
  const cursorAtual = checkpoint?.cursor || null
  const start = Date.now()

  if (etapaAtual === 'contatos') {
    await syncContatos(cursorAtual)
    await salvarCheckpoint('automacoes')
  }

  if (['contatos', 'automacoes'].includes(etapaAtual)) {
    await syncAutomacoes()
    await salvarCheckpoint('campanhas')
  }

  if (['contatos', 'automacoes', 'campanhas'].includes(etapaAtual)) {
    await syncCampanhas()
    await salvarCheckpoint('conversoes')
  }

  if (['contatos', 'automacoes', 'campanhas', 'conversoes'].includes(etapaAtual)) {
    await syncConversoes(etapaAtual === 'conversoes' ? cursorAtual : null)
    await salvarCheckpoint('metricas_email')
  }

  if (['contatos', 'automacoes', 'campanhas', 'conversoes', 'metricas_email'].includes(etapaAtual)) {
    await syncMetricasEmail()
    await salvarCheckpoint('whatsapp')
  }

  await syncEventosWhatsapp(etapaAtual === 'whatsapp' ? cursorAtual : null)

  await limparCheckpoint()

  const secs = ((Date.now() - start) / 1000).toFixed(1)
  console.log(`\n=== Carga RD Station concluída em ${secs}s ===`)
}

run().catch(err => {
  console.error('[rd-seed] ERRO FATAL:', err.message)
  process.exit(1)
})
