#!/usr/bin/env node
/**
 * Approval tools for a mission.
 *
 * A mission may ask a person to decide something sensitive (send an email,
 * publish, spend, delete) and then report the pending decision. It may not
 * decide its own request: the decision tool is only exposed when the deployment
 * explicitly allows it, which the server side does not.
 *
 * Environment: MNDT_API (product API base), MNDT_ACTOR (identity without a run record),
 * MNDT_ACTOR_FILE (record a running mission publishes per call).
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'

/** A refusal this server writes: its words are served. Any other error's text goes to stderr only. */
class ToolRefusal extends Error {}

/**
 * @param error - what failed under a tool call.
 * @param label - this server's name, for stderr.
 * @returns what the answer may say: the server's own refusal, or a fixed sentence.
 */
function publicMessage(error, label) {
  if (error instanceof ToolRefusal) return error.message
  process.stderr.write(`${label}: a call failed: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}\n`)
  return 'the call failed'
}

const API = process.env.MNDT_API ?? 'http://127.0.0.1:8795'
const ACTOR = process.env.MNDT_ACTOR ?? 'duke@datanalysis.re'
const ACTOR_FILE = process.env.MNDT_ACTOR_FILE ?? ''
const GATEWAY_SECRET = (() => {
  const path = process.env.MNDT_GATEWAY_SECRET_FILE ?? ''
  if (path === '') return ''
  try { return readFileSync(path, 'utf8').trim() } catch { return '' }
})()
const MAY_DECIDE = process.env.MNDT_APPROVALS_ALLOW_DECIDE === '1'

/**
 * The running run's record, read ONCE when a tool call starts (one read of one
 * file, which the runner writes whole and renames): its actor, its id and its
 * token, carried by every request of that call. A call left in flight after its
 * run ended keeps its own token, which the API no longer serves.
 * @returns the record; empty fields when none is published.
 */
async function readRun() {
  const none = { actor: '', missionId: '', token: '' }
  const raw = await readFile(ACTOR_FILE, 'utf8').catch(() => '')
  if (raw.trim() === '') return none
  try {
    const record = JSON.parse(raw)
    const text = (value) => (typeof value === 'string' ? value : '')
    return { actor: text(record.actor), missionId: text(record.missionId), token: text(record.token) }
  } catch {
    return none
  }
}

/** The record of the tool call being served (readRun, once per call). */
const callRun = new AsyncLocalStorage()

/**
 * Who a request acts for, and the run it belongs to. In a tool call, with a run
 * record configured (MNDT_ACTOR_FILE): the record read when the call started, and
 * nobody else; no run published, the call is refused, never filed as the owner's.
 * Without a record configured, or outside a tool call (the listing of the mounted
 * connectors, read-only): the configured person.
 * @returns the identity and the run headers.
 */
function whoNow() {
  const run = callRun.getStore()
  if (ACTOR_FILE === '' || run === undefined) return { actor: ACTOR, headers: {} }
  if (run.actor === '') throw new ToolRefusal('aucun tour en cours : la demande n’est pas reçue')
  return {
    actor: run.actor,
    headers: {
      ...(run.missionId === '' ? {} : { 'x-mndt-run': run.missionId }),
      ...(run.token === '' ? {} : { 'x-mndt-run-token': run.token }),
    },
  }
}

const KINDS = ['send-email', 'publish', 'spend', 'delete']

/**
 * The tools, propose_agent's connectors limited to those mounted in this space: an
 * agent proposes only those, instead of asking for one that does not exist and
 * seeing its card refused. The API is asked at each listing, briefly; without an
 * answer, the tools as written, at once (#132), and the API asked again in the
 * background (followUp).
 * @param answer - the API's answer to /connectors (undefined: none).
 * @returns the tools to list.
 */
function toolsFrom(answer) {
  // The memory's cards are offered only where the space has a memory base: a tool that
  // could only refuse has no place in every prompt (03/12). No answer: not offered.
  const offered = tools
    .filter(tool => answer?.memory === true || !MEMORY_CARDS.has(tool.name))
    // A member's connection card, where the space keeps personal connections (contract of 04/12, §4).
    .filter(tool => answer?.connections === true || tool.name !== 'propose_connection')
  // An answer without the list says nothing: the tools as written, never « none ».
  const mounted = answer === undefined || answer === null || !Array.isArray(answer.connectors) ? undefined : answer.connectors
    .filter(row => row !== null && typeof row === 'object' && row.enabled === true && typeof row.server === 'string')
    .map(row => row.server)
  // Sorted, each once: the same connectors make the same schema, byte for byte (one cache prefix).
  return withMounted(offered, mounted === undefined ? undefined : [...new Set(mounted)].sort())
}

/** @returns the API's answer to /connectors, or undefined when it gives none within 1.5 s. */
async function connectorsAnswer() {
  return call('/connectors', { signal: AbortSignal.timeout(1500) }).catch(() => undefined)
}

/** The list last served, as JSON: what a later answer of the API is compared with. */
let served
/** Whether the API is being asked again in the background. */
let following = false
/**
 * How often the API is asked again after a listing it did not answer: every second
 * for the first minute (a restart: the API serves within seconds), then every 30 s,
 * with no end until it answers. A bound would bring the fault back, in silence, for
 * an API that starts late (C on #197).
 */
const FOLLOW_FAST_MS = Number(process.env.MNDT_APPROVALS_FOLLOW_FAST_MS ?? 1000)
const FOLLOW_FAST_FOR_MS = Number(process.env.MNDT_APPROVALS_FOLLOW_FAST_FOR_MS ?? 60_000)
const FOLLOW_SLOW_MS = Number(process.env.MNDT_APPROVALS_FOLLOW_SLOW_MS ?? 30_000)

/**
 * After a listing the API did not answer (a restart: the connector lists before the
 * API serves), ask it again until it answers; if its answer changes the list (the
 * memory's cards, the mounted connectors), say so (tools/list_changed) and the host
 * lists again. Without it, a space with a memory base never had its approvals ready
 * after a restart: the host requires the memory's cards, the first listing had none,
 * and every turn failed « outils indisponibles » (the tenth jump's rehearsal).
 * The timers are unref'd: they never keep the connector alive on their own.
 */
function followUp() {
  if (following) return
  following = true
  const fastUntil = Date.now() + FOLLOW_FAST_FOR_MS
  let said = false
  const later = () => { setTimeout(() => { void again() }, Date.now() < fastUntil ? FOLLOW_FAST_MS : FOLLOW_SLOW_MS).unref() }
  const again = async () => {
    const answer = await connectorsAnswer()
    if (answer === undefined) {
      // Said once, after the first minute: an API that never starts leaves a line in
      // the logs, and one only, however long the following lasts (C on #197).
      if (!said && Date.now() >= fastUntil) {
        said = true
        process.stderr.write('approvals: the API never answered /connectors in the first minute: asked again every 30 s, the tools stay as written until it answers\n')
      }
      later()
      return
    }
    following = false
    if (JSON.stringify(toolsFrom(answer)) !== served) process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n`)
  }
  later()
}

/** @returns the tools to list now; without an answer of the API, followed up. */
async function listedTools() {
  const answer = await connectorsAnswer()
  const listed = toolsFrom(answer)
  served = JSON.stringify(listed)
  if (answer === undefined) followUp()
  return listed
}

/** The memory's cards: offered only where the space has a memory base. */
const MEMORY_CARDS = new Set(['propose_memory', 'propose_memory_scope'])
// A card's id is never given to the model (recette, 22/12: it wrote « apr_… » to Stéphane): it cannot write it.
const ID_ONLY_FOR_TOOLS = ' Never ask a person for an id.'
// The tools that need a card's id (list, read, decide) get it, with the rule beside it.
const IDS_FOR_TOOLS_ONLY = 'Ids (apr_…) are for your tools only: never write one in your answer, never ask a person for one.'

/**
 * Where the API filed the card (14th D), said to the agent so it tells the person.
 * @param {unknown} filed - the API's `filed`, absent from an older API.
 * @returns {string} the sentence, or nothing.
 */
function whereFiled(filed) {
  if (filed === 'person-lane') return ' The card waits in the person\'s own lane, not in this channel: tell them it waits in their lane (« dans ta lane »).'
  if (filed === 'this-channel') return ' The card waits here, in this conversation.'
  return ''
}

/** A card's kind, its state and why it cannot be approved, in the words the agent may say (never the codes). */
const KIND_WORDS = {
  'send-email': 'envoi d’un e-mail', publish: 'publication', spend: 'dépense', delete: 'suppression',
  propose_agent: 'création d’un agent', propose_context: 'informations du canal', propose_schedule: 'tâche planifiée',
  propose_memory: 'note de mémoire', propose_memory_scope: 'partage d’une note', propose_connection: 'connexion d’un compte',
}
const STATE_WORDS = { pending: 'en attente', approved: 'validée', rejected: 'refusée', writing: 'en cours d’écriture', failed: 'échouée' }
const REFUSED_WORDS = {
  'not-personal': 'seule une note personnelle se déplace',
  'person-only': 'une note personnelle s’approuve par la personne elle-même',
  'member-only': 'seul un membre du canal l’approuve',
  'owner-or-admin': 'la mémoire d’un agent s’approuve par un owner ou un admin',
  'role-too-low': 'ce rôle ne permet pas d’approuver cette note pour ces lecteurs',
  'domain-missing': 'il manque un des domaines de cette note',
  'author-only': 'seul l’auteur d’une note la déplace',
  'note-gone': 'la note visée n’existe plus',
  'memory-unavailable': 'la mémoire est indisponible',
}

/**
 * @param {Record<string, unknown>} row - a card as GET /approvals serves it.
 * @returns {string} its lines in words: no internal code, no channel or message id.
 */
function cardInWords(row) {
  const said = (table, key) => (typeof key === 'string' && Object.hasOwn(table, key) ? table[key] : 'autre')
  const lines = [
    `${row.id} (id for your tools only)`,
    `Carte : ${String(row.title ?? '')}`,
    `Sorte : ${said(KIND_WORDS, row.kind)}`,
    `État : ${said(STATE_WORDS, row.state)}`,
    `Demandée par : ${String(row.requestedBy ?? '')}`,
  ]
  if (typeof row.decidedBy === 'string') lines.push(`Décidée par : ${row.decidedBy}`)
  if (typeof row.reason === 'string' && row.reason !== '') lines.push(`Motif : ${row.reason}`)
  if (typeof row.refusedBecause === 'string') lines.push(`Ne peut pas être validée : ${said(REFUSED_WORDS, row.refusedBecause)}`)
  const proposal = row.memoryProposal
  if (proposal !== null && typeof proposal === 'object' && typeof proposal.text === 'string') lines.push(`Texte proposé : ${proposal.text}`)
  return lines.join('\n')
}

/**
 * @param offered - the tools this space is offered. @param mounted - its mounted connectors, if known.
 * @returns them, propose_agent naming the mounted connectors as its only values.
 */
function withMounted(offered, mounted) {
  const tools = offered
  if (mounted === undefined) return tools
  return tools.map((tool) => {
    if (tool.name !== 'propose_agent') return tool
    // In the schema, as its only values: the shortest way to say it (the schemas
    // go out with every call); the API's refusal names them too.
    return {
      ...tool,
      inputSchema: {
        ...tool.inputSchema,
        properties: {
          ...tool.inputSchema.properties,
          connectors: mounted.length === 0
            ? { type: 'array', items: { type: 'string' }, maxItems: 0 }
            : { type: 'array', items: { type: 'string', enum: mounted } },
        },
      },
    }
  })
}

/** @param path - API path. @param init - fetch options. @returns parsed body. */
async function call(path, init = {}) {
  const who = whoNow()
  const response = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(init.headers ?? {}),
      'x-forwarded-email': who.actor,
      // The API believes this identity only with the gateway's secret (a file outside /state).
      ...(GATEWAY_SECRET === '' ? {} : { 'x-mndt-gateway': GATEWAY_SECRET }),
      ...who.headers,
    },
  })
  const text = await response.text()
  let body
  try {
    body = JSON.parse(text)
  } catch {
    body = { raw: text }
  }
  // The product's own refusal (its error, written by the host) is served; any other answer's text is not.
  if (!response.ok && typeof body.error === 'string') throw new ToolRefusal(`API ${response.status}: ${body.error}`)
  if (!response.ok) throw new Error(`API ${response.status}: ${text.slice(0, 300)}`)
  return body
}

const tools = [
  {
    name: 'request_approval',
    description: 'Ask a person to approve a sensitive action. Executes nothing.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: KINDS },
        title: { type: 'string', description: 'One line to decide on' },
        to: { type: 'string', description: 'send-email: recipient' },
        subject: { type: 'string', description: 'send-email: subject' },
        body: { type: 'string', description: 'send-email: draft' },
        amount: { type: 'number', description: 'spend: amount' },
        target: { type: 'string', description: 'publish/delete: what' },
      },
      required: ['kind', 'title'],
    },
  },
  {
    name: 'propose_agent',
    description: 'Propose a new agent, as a card an owner or admin approves. Creates nothing: approval creates exactly this.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        handle: { type: 'string', description: 'a-z, 0-9, dashes; 2-32' },
        provider: { type: 'string', description: 'From GET /models' },
        model: { type: 'string', description: 'From GET /models' },
        instructions: { type: 'string', description: '≤ 2 000 chars: « ## Rôle », « ## Objectif », « ## Ne décide pas » (what it leaves to a person: sending, paying, deciding for the team)' },
        connectors: { type: 'array', items: { type: 'string' } },
        eurPerMonth: { type: 'number', description: 'Monthly ceiling, € (default 5; above 5, owner only)' },
        title: { type: 'string' },
      },
      required: ['name', 'handle', 'provider', 'model'],
    },
  },
  {
    name: 'propose_context',
    description: 'Propose this channel\'s new context (facts, never orders), as a card an owner or admin approves. Changes nothing: approval writes it if unchanged since baseVersion.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '≤ 4 000 chars; empty erases' },
        baseVersion: { type: 'number', description: 'The version in your instructions (0: none)' },
      },
      required: ['text', 'baseVersion'],
    },
  },
  {
    name: 'propose_schedule',
    description: 'Propose a recurring task you will run, as a card an owner or admin approves. Runs nothing: approval schedules exactly this, here.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '≤ 80 chars, one line' },
        instructions: { type: 'string', description: 'What to do each run, ≤ 4 000 chars' },
        cadence: { type: 'object', description: '{ every: day|week|month, days: [1-7] (week), monthDay: 1-28 (month), at: HH:MM } or { cron }; at most hourly' },
        eurPerRun: { type: 'number', description: 'Cost bound per run, € (0.01-5, default 0.5)' },
      },
      required: ['title', 'instructions', 'cadence'],
    },
  },
  {
    name: 'propose_memory',
    description: 'Propose a note for the team memory; a person approves. Writes nothing.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['fact', 'decision', 'preference'] },
        text: { type: 'string' },
        scope: { type: 'string', enum: ['person', 'group', 'agent', 'company'] },
        minRole: { type: 'string', enum: ['viewer', 'operator', 'admin', 'owner'], description: 'company only' },
        domains: { type: 'array', items: { type: 'string' } },
      },
      required: ['kind', 'text', 'scope'],
    },
  },
  {
    name: 'propose_memory_scope',
    description: 'Propose moving a note served this turn (its [id]); its author approves. Moves nothing.',
    inputSchema: {
      type: 'object',
      properties: { noteId: { type: 'string' }, scope: { type: 'string', enum: ['person', 'group', 'agent', 'company'] }, minRole: { type: 'string' } },
      required: ['noteId', 'scope'],
    },
  },
  {
    name: 'propose_connection',
    description: 'Offer the person you act for to connect (or disconnect) one of their own accounts. They do it themselves; you never ask for a key.',
    inputSchema: {
      type: 'object',
      properties: {
        connector: { type: 'string', enum: ['qonto', 'lemlist', 'brevo', 'office365', 'attio'] },
        action: { type: 'string', enum: ['connect', 'disconnect'] },
      },
      required: ['connector', 'action'],
    },
  },
  {
    name: 'ask_peers',
    description: 'Ask one or two agents of this channel for advice when blocked. Then end your turn in one sentence: you are run again with their advices.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string' },
        tried: { type: 'string' },
        blocker: { type: 'string' },
        options: { type: 'array', items: { type: 'string' } },
        need: { type: 'string', enum: ['fact', 'opinion', 'check', 'choice'] },
        peers: { type: 'array', items: { type: 'string' }, description: 'Agent ids from your instructions' },
      },
      required: ['task', 'tried', 'blocker', 'options', 'need', 'peers'],
    },
  },
  {
    name: 'list_pending_approvals',
    description: 'List the decisions waiting for a person.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'read_approval',
    description: 'Read one approval and its decision.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
]
if (MAY_DECIDE) {
  tools.push({
    name: 'decide_approval',
    description: 'Decide an approval. Only exposed when the deployment allows it.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        decision: { type: 'string', enum: ['approved', 'rejected'] },
        reason: { type: 'string' },
      },
      required: ['id', 'decision'],
    },
  })
}

/** @param name - tool name. @param args - tool arguments. @returns text answer. */
async function run(name, args) {
  if (name === 'request_approval') {
    if (!KINDS.includes(String(args.kind))) throw new ToolRefusal(`kind ${String(args.kind)} is not one of ${KINDS.join(', ')}`)
    const payload = {}
    for (const key of ['to', 'subject', 'body', 'amount', 'target']) {
      if (args[key] !== undefined) payload[key] = args[key]
    }
    const body = await call('/approvals', {
      method: 'POST',
      body: JSON.stringify({ kind: args.kind, title: args.title, payload }),
    })
    return `pending approval (${body.approval.kind}): ${body.approval.title}. A person must decide it; nothing was executed.${ID_ONLY_FOR_TOOLS}`
  }
  if (name === 'propose_agent') {
    const proposal = {}
    for (const key of ['name', 'handle', 'provider', 'model', 'instructions', 'connectors', 'eurPerMonth']) {
      if (args[key] !== undefined) proposal[key] = args[key]
    }
    const body = await call('/approvals', {
      method: 'POST',
      body: JSON.stringify({ kind: 'propose_agent', ...(args.title === undefined ? {} : { title: args.title }), payload: {}, proposal }),
    })
    return `pending approval (propose_agent): ${body.approval.title}. An owner or an admin must approve it; no agent was created.${ID_ONLY_FOR_TOOLS}`
  }
  if (name === 'propose_context') {
    const body = await call('/approvals', {
      method: 'POST',
      body: JSON.stringify({ kind: 'propose_context', payload: {}, contextProposal: { text: args.text, baseVersion: args.baseVersion } }),
    })
    return `pending approval (propose_context): ${body.approval.title}. An owner or an admin must approve it; the context did not change.${ID_ONLY_FOR_TOOLS}`
  }
  if (name === 'propose_schedule') {
    const schedule = {}
    for (const key of ['title', 'instructions', 'cadence', 'eurPerRun']) {
      if (args[key] !== undefined) schedule[key] = args[key]
    }
    const body = await call('/approvals', {
      method: 'POST',
      body: JSON.stringify({ kind: 'propose_schedule', payload: {}, schedule }),
    })
    return `pending approval (propose_schedule): ${body.approval.title}. An owner or an admin must approve it; nothing is scheduled yet.${ID_ONLY_FOR_TOOLS}`
  }
  if (name === 'propose_memory' || name === 'propose_memory_scope') {
    const memory = {}
    for (const key of ['kind', 'text', 'scope', 'minRole', 'domains', 'noteId']) {
      if (args[key] !== undefined) memory[key] = args[key]
    }
    const body = await call('/approvals', { method: 'POST', body: JSON.stringify({ kind: name, payload: {}, memory }) })
    return `pending approval (${name}): ${body.approval.title}. A person must approve it; the memory did not change.${whereFiled(body.filed)}${ID_ONLY_FOR_TOOLS}`
  }
  if (name === 'propose_connection') {
    const body = await call('/approvals', {
      method: 'POST',
      body: JSON.stringify({ kind: 'propose_connection', payload: {}, connectionProposal: { connector: args.connector, action: args.action } }),
    })
    return `pending approval (propose_connection): ${body.approval.title}. The person does it from their settings; never ask them for a key in the conversation.${whereFiled(body.filed)}${ID_ONLY_FOR_TOOLS}`
  }
  if (name === 'ask_peers') {
    const body = await call('/help', {
      method: 'POST',
      body: JSON.stringify({ task: args.task, tried: args.tried, blocker: args.blocker, options: args.options, need: args.need, peers: args.peers }),
    })
    return `help request recorded (${body.help.peers} peer(s)). End your turn now, in one sentence: you will be run again with their advices.`
  }
  if (name === 'list_pending_approvals') {
    const body = await call('/approvals?state=pending')
    if (body.approvals.length === 0) return 'No decision is waiting.'
    return [...body.approvals.map(row => `${row.id} : ${KIND_WORDS[row.kind] ?? 'autre'}, « ${row.title} » (demandée par ${row.requestedBy})`), IDS_FOR_TOOLS_ONLY].join('\n')
  }
  if (name === 'read_approval') {
    const body = await call('/approvals?state=all')
    const row = body.approvals.find(item => item.id === args.id)
    if (row === undefined) return `No approval ${String(args.id)}.`
    return `${cardInWords(row)}\n${IDS_FOR_TOOLS_ONLY}`
  }
  if (name === 'decide_approval' && MAY_DECIDE) {
    const body = await call(`/approvals/${encodeURIComponent(String(args.id))}/decide`, {
      method: 'POST',
      body: JSON.stringify({ decision: args.decision, ...(args.reason === undefined ? {} : { reason: args.reason }) }),
    })
    return `approval ${body.approval.id} is now ${body.approval.state}. ${IDS_FOR_TOOLS_ONLY}`
  }
  throw new ToolRefusal(`unknown tool ${name}`)
}

const lines = createInterface({ input: process.stdin })
lines.on('line', (line) => {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  const reply = (payload) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, ...payload })}\n`)
  // A message without an id is a notification: never answered, whatever its method.
  if (message.id === undefined || message.id === null) return
  if (message.method === 'initialize') {
    reply({ result: { protocolVersion: '2024-11-05', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'approvals', version: '1.0.0' } } })
    return
  }
  if (message.method === 'tools/list') {
    void listedTools().then(listed => reply({ result: { tools: listed } }))
    return
  }
  if (message.method === 'tools/call') {
    void (ACTOR_FILE === '' ? Promise.resolve(undefined) : readRun())
      .then(record => (record === undefined
        ? run(message.params?.name, message.params?.arguments ?? {})
        : callRun.run(record, () => run(message.params?.name, message.params?.arguments ?? {}))))
      .then(
      text => reply({ result: { content: [{ type: 'text', text }] } }),
      error => reply({ result: { isError: true, content: [{ type: 'text', text: `approvals: ${publicMessage(error, 'approvals')}` }] } }),
    )
    return
  }
  if (message.method === 'ping') {
    reply({ result: {} })
    return
  }
  // Any other request is answered, never left pending: the MCP client first
  // probes the newer protocol (server/discover) and, left unanswered, waits its
  // whole request timeout (60 s) before the classic handshake, so the tools
  // arrived a minute after start.
  reply({ error: { code: -32601, message: `approvals: method not found: ${String(message.method).slice(0, 64)}` } })
})
