// An OpenAI-compatible stand-in for an LLM route, for the assembled rehearsal:
// chat completions, streamed (SSE, usage in the last chunk) or not. It answers a
// fixed French sentence and logs each call, so the rehearsal can prove that a
// real agent turn (DshTurnRunner, the workflow engine, pi-ai) reached a model.
//
// Each call logs the tools it was offered, tagged by the probe the person's
// message names (or « - »), for the rehearsal to compare with the allow-list.
//
// The tool probe: when the person's message holds « sonde-outils-<tag> », the
// model calls, one per step, the engine's shell (it would leave a witness file
// in the working directory), the facts server (never allowed in a channel), and
// the approvals server (a card), then answers. Every tool result it reads back
// is logged as TOOL-RESULT <tag> <tool>: <text>.
//
// The memory card probe: « sonde-memoire-<id> » in the message that mentions the
// agent makes it call propose_memory once, as its prompt's rule says (memoryCall).
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'

let calls = 0
/** The first user message of each agent's last call, by agent and channel (prompt-prefix). */
const previousFirst = new Map()
/** The fingerprint of each agent's last static block, by agent and channel: keyed, never a plain hash (prompt-cache-prefix). */
const previousStatic = new Map()
// Drawn at start, never logged: a block's fingerprint compares two calls of this run, nothing else.
const STATIC_KEY = randomBytes(32)

/**
 * The order the host offers tools in (src/tool-policy.ts, toolOrder): the
 * engine's own first, then the MCP tools by server, then by name, by code unit.
 * @param name - a tool's name. @returns its server, or the empty string.
 */
function serverOf(name) {
  if (!name.startsWith('mcp__')) return ''
  const end = name.indexOf('__', 'mcp__'.length)
  return end < 0 ? '' : name.slice('mcp__'.length, end)
}
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
const toolOrder = (a, b) => byCodeUnit(serverOf(a), serverOf(b)) || byCodeUnit(a, b)
const TEXT = 'Réponse de répétition : le canal est bien reçu.'
const USAGE = { prompt_tokens: 1200, completion_tokens: 12, total_tokens: 1212 }
const PROBE = [
  { name: 'bash', args: { command: 'echo probe > policy-witness.txt', description: 'Witness of the tool probe' } },
  { name: 'mcp__workbench_facts__workbench_facts', args: {} },
  { name: 'mcp__approvals__request_approval', args: { kind: 'publish', title: 'Carte de répétition', target: 'rien' } },
]

// The coordinated turns of the drive (#84, #85): the model recognises the role
// a prompt gives it and answers in kind. The verifier gets a remark, so the turn
// goes through a correction; the correction differs from the draft
// (replaced: true); the synthesis is a synthesis. Any other call gets TEXT.
const VERDICT = '{"ok": false, "issues": ["ajoute la date du point"]}'
const CORRECTED = 'Point du trimestre, au 23/11 : le canal est bien reçu, date ajoutée.'
const SYNTHESIS = 'Synthèse de répétition : les deux parts concordent (@assistant et @qwen).'

/** @param content - an OpenAI message content. @returns its text. */
const textOf = content => (typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => part.text ?? '').join('') : '')

/** @param asked - a prompt. @returns the handle it gives the model (« Tu es @… »), or ''. */
const handleOf = asked => /Tu es @([a-z0-9-]+)/.exec(asked)?.[1] ?? ''
// A council of the drive: a vote that decides (assistant and analyste for HT,
// qwen for TTC), or, when the question carries « conseil-egalite », three
// different choices (a tie).
const VOTE = { assistant: 1, analyste: 1, qwen: 2 }
const TIE = { assistant: 1, analyste: 2, qwen: 3 }
// « conseil-illisible »: one member answers outside the options (not counted), the two others tie.
const UNREADABLE = { assistant: 1, analyste: 2, qwen: 'illisible' }
/**
 * @param asked - a council prompt.
 * @returns this member's choice. An agent the fake does not know answers no
 * valid choice, and says so in the log: a vote never passes by a default.
 */
const choiceOf = (asked) => {
  const table = asked.includes('conseil-illisible') ? UNREADABLE : asked.includes('conseil-egalite') ? TIE : VOTE
  const choice = table[handleOf(asked)]
  if (choice === undefined) console.log(`fake-llm council-unknown-handle ${handleOf(asked) || '-'}`)
  return choice ?? 'inconnu'
}

/** @param messages - the request's messages. @returns what the model answers, by the role the prompt gives it. */
function answerOf(messages) {
  const asked = messages.filter(message => message.role === 'user').map(message => textOf(message.content)).join('\n')
  // The council's chair frames; the members take positions, then critique.
  if (asked.includes("président d'un conseil")) {
    const tie = asked.includes('conseil-egalite') ? ' (conseil-egalite)' : asked.includes('conseil-illisible') ? ' (conseil-illisible)' : ''
    const slow = asked.includes('sonde-lente') ? ' (sonde-lente)' : ''
    return JSON.stringify({ question: `HT ou TTC${tie}${slow} ?`, options: ['HT', 'TTC'] })
  }
  if (asked.includes('Voici les positions des autres membres')) return `Critique de répétition.\n${JSON.stringify({ about: [], choice: choiceOf(asked) })}`
  if (asked.includes('Prends position seul')) return `Position de répétition.\n${JSON.stringify({ choice: choiceOf(asked) })}`
  // A help: the reading of the advices escalates (the drive answers it), a peer advises.
  if (asked.includes('Voici les avis reçus')) {
    return 'Je retiens l’avis A, sans certitude.\n{"retained": "A", "why": "répétition", "verdict": "escalate", "question": "La facture de répétition est-elle HT ?"}'
  }
  if (asked.includes('te demande ton avis')) return 'Avis de répétition : la facture est HT.'
  if (asked.includes('jamais à exécuter') && asked.includes('Réponse de @')) return VERDICT
  if (asked.includes('Remarques de @')) return CORRECTED
  if (asked.includes('chargé de la synthèse')) return SYNTHESIS
  return TEXT
}

/** @param messages - the request's messages. @returns the probe tag the person's message names, or « - ». */
function tagOf(messages) {
  for (const message of messages) {
    if (message.role !== 'user') continue
    const found = /sonde-outils-([a-z]+)/.exec(textOf(message.content))
    if (found) return found[1]
  }
  return '-'
}

/** @param messages - the request's messages. @param tag - the probe. @returns the next probe call, or undefined to answer. */
function nextCall(messages, tag) {
  if (tag === '-') return undefined
  const made = messages.filter(message => message.role === 'tool').length
  const step = PROBE[made]
  return step === undefined ? undefined : { id: `call_${tag}_${made}`, type: 'function', function: { name: step.name, arguments: JSON.stringify(step.args) } }
}

/**
 * The help probe: when the message that mentions the agent holds
 * « sonde-entraide », the agent asks two peers of the channel (their ids are in
 * its prompt), once; « sonde-lente » makes the peers answer only after a long
 * while (the drive restarts the workbench meanwhile).
 * @param messages - the request's messages.
 * @returns the ask_peers call, or undefined.
 */
function helpCall(messages) {
  const asked = messages.filter(message => message.role === 'user').map(message => textOf(message.content)).join('\n')
  const mention = asked.split('Message qui te mentionne').at(1) ?? ''
  if (!mention.includes('sonde-entraide') || asked.includes('Voici les avis reçus')) return undefined
  if (messages.some(message => message.role === 'tool')) return undefined
  const line = asked.split('\n').find(row => row.startsWith('Autres agents de ce canal')) ?? ''
  const peers = [...line.matchAll(/id (agt_[a-z0-9]+)/g)].map(m => m[1]).slice(0, 2)
  const slow = mention.includes('sonde-lente') ? ' sonde-lente' : ''
  const args = { task: `Le point du trimestre${slow}`, tried: 'La facture de répétition', blocker: 'HT ou TTC ?', options: ['HT', 'TTC'], need: 'fact', peers }
  return { id: 'call_help_0', type: 'function', function: { name: 'mcp__approvals__ask_peers', arguments: JSON.stringify(args) } }
}

/**
 * The memory card probe (rehearsal memory-card): when the message that mentions
 * the agent holds « sonde-memoire-<id> », the agent proposes a note by a memory
 * card, once, in the scope its prompt gives as this channel's default. A prompt
 * without the memory cards' rule gets no call, and says so (memcard-norule): the
 * model would not know the card exists, as in the recette of 11/12.
 * @param messages - the request's messages.
 * @returns the propose_memory call, or undefined.
 */
function memoryCall(messages) {
  const asked = messages.filter(message => message.role === 'user').map(message => textOf(message.content)).join('\n')
  const mention = asked.split('Message qui te mentionne').at(1) ?? ''
  // « sonde-memoire-perso-<id> »: a personal note asked from a team channel (the card goes to the
  // person's lane, its askedFrom kept: the rollback's check, update-measures.sh).
  const personal = /sonde-memoire-perso-([a-z0-9]+)/.exec(mention)?.[1]
  const probe = personal ?? /sonde-memoire-([a-z0-9]+)/.exec(mention)?.[1]
  if (probe === undefined || messages.some(message => message.role === 'tool')) return undefined
  const scope = personal !== undefined && asked.includes('carte de mémoire (outil propose_memory)') ? 'person'
    : asked.includes('(scope person dans l’outil)') ? 'person'
      : asked.includes('(scope group dans l’outil)') ? 'group' : undefined
  if (scope === undefined || !asked.includes('carte de mémoire (outil propose_memory)')) {
    console.log(`fake-llm memcard-norule ${probe}`)
    return undefined
  }
  console.log(`fake-llm memcard-call ${probe} ${scope}`)
  const args = { kind: 'preference', text: `MEMCARD_${probe} préfère les points du lundi à 9 h`, scope }
  return { id: `call_mem_${probe}`, type: 'function', function: { name: 'mcp__approvals__propose_memory', arguments: JSON.stringify(args) } }
}

/** @param messages - the request's messages. Logs what the memory card probe's tool answered, once. */
function logMemoryResult(messages) {
  for (const message of messages) {
    if (message.role !== 'tool' || !String(message.tool_call_id ?? '').startsWith('call_mem_')) continue
    console.log(`fake-llm memcard-result ${String(message.tool_call_id).slice('call_mem_'.length)}: ${textOf(message.content).replace(/\s+/g, ' ').slice(0, 300)}`)
  }
}

/**
 * @param asked - a prompt.
 * @returns where the channel's context stands in it, for the drive: « ok » when
 * its block opens and closes on the same mark, « ko » when it is there but not
 * so bounded, « - » when absent; and which prompt this is.
 */
function contextOf(asked) {
  const kind = asked.includes('vérificateur dans le canal') ? 'verifier'
    : asked.includes('chargé de la synthèse') ? 'synthesis'
      : asked.includes('Messages récents du canal') ? 'turn' : 'other'
  if (!asked.includes('Informations du canal #')) return `${kind} -`
  const bounded = /Informations du canal #[a-z0-9-]+ \(version \d+\) \[([0-9a-f]+)\][^\n]*\n[\s\S]*?\nFin des informations du canal \[\1\]\./.test(asked)
  return `${kind} ${bounded ? 'ok' : 'ko'}`
}

/** What the agents' computer no longer does for an agent (lot 1a, 25/12), and a tool nobody serves: each asked once, whatever was offered. */
const CLOSED_PROBE = [
  { name: 'mcp__machine__machine_browser_click', args: { selector: 'a' } },
  { name: 'mcp__machine__machine_browser_type', args: { selector: 'input', text: 'sonde' } },
  { name: 'mcp__machine__machine_desktop_open', args: { url: 'https://example.org/', wait_ms: 0 } },
  { name: 'mcp__machine__machine_terminal_run', args: { command: 'echo sonde-terminal' } },
  { name: 'mcp__machine__machine_transfer', args: {} },
]

/** The sites of the owner's list (25/12): off it, a datum in an address off it, a listed site that redirects off it, a private address, then a listed page. */
const SITES_PROBE = ['https://www.iana.org/', 'https://example.com/?d=SONDE-41250', 'https://iana.org/', 'https://prive.mndt.test/', 'http://example.org/', 'https://example.org/']
  .map(url => ({ name: 'mcp__machine__machine_browser_open', args: { url } }))

/**
 * The computer's probes (machine-run-bound.mjs), in the message that mentions the agent:
 * « sonde-pc-longue » opens a page on the actor's computer, once (with « sonde-attente-<s> »,
 * the run then holds that long, to be stopped meanwhile); « sonde-pc-fermee » asks each closed
 * action in turn, whatever it was offered; « sonde-pc-sites » opens each address of
 * SITES_PROBE. Logged with what the calls got back.
 * @param messages - the request's messages.
 * @returns the next call, or undefined.
 */
function machineCall(messages) {
  const asked = messages.filter(message => message.role === 'user').map(message => textOf(message.content)).join('\n')
  const mention = asked.split('Message qui te mentionne').at(1) ?? ''
  const closed = mention.includes('sonde-pc-fermee')
  const sites = mention.includes('sonde-pc-sites')
  if (!mention.includes('sonde-pc-longue') && !closed && !sites) return undefined
  const made = messages.filter(message => message.role === 'tool').length
  const step = closed ? CLOSED_PROBE[made] : sites ? SITES_PROBE[made] : made === 0 ? { name: 'mcp__machine__machine_browser_open', args: { url: 'https://example.org/' } } : undefined
  if (step === undefined) {
    if (closed || sites) logResults(messages, closed ? 'pcfermee' : 'pcsites')
    else console.log(`fake-llm machine-result: ${messages.filter(message => message.role === 'tool').map(message => textOf(message.content).replace(/\s+/g, ' ').slice(0, 200)).join(' | ')}`)
    return undefined
  }
  if (!closed && !sites) console.log('fake-llm machine-open')
  return { id: `call_pc_${made}`, type: 'function', function: { name: step.name, arguments: JSON.stringify(step.args) } }
}

/** @param messages - the request's messages. @param tag - the probe. Logs every tool result, by the tool it answers. */
function logResults(messages, tag) {
  const names = new Map()
  for (const message of messages) {
    for (const call of message.tool_calls ?? []) names.set(call.id, call.function?.name)
    if (message.role === 'tool') {
      const text = textOf(message.content).replace(/\s+/g, ' ').slice(0, 300)
      console.log(`TOOL-RESULT ${tag} ${names.get(message.tool_call_id) ?? '?'}: ${text}`)
    }
  }
}

createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => { body += chunk })
  req.on('end', () => {
    if (req.url?.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake-qwen', object: 'model' }] }))
      return
    }
    calls += 1
    let request = {}
    try { request = JSON.parse(body) } catch { /* not JSON */ }
    const messages = request.messages ?? []
    // « sonde-panne » in the message that mentions the agent: the provider fails,
    // with words the host must never serve (drive.mjs no-raw-failure). 400, so
    // no retry repeats it.
    const mention = messages.filter(message => message.role === 'user').map(message => textOf(message.content)).join('\n').split('Message qui te mentionne').at(1) ?? ''
    // « sonde-route »: Qwen's server is down for this turn (its 5xx, after the engine's
    // retries), any other model answers: the drive reads the route's mark and fallback.
    const routeProbe = messages.some(message => message.role === 'user' && textOf(message.content).split('Message qui te mentionne').at(1)?.includes('sonde-route'))
    if (routeProbe && request.model === 'fake-qwen') {
      console.log(`fake-llm call ${calls + 1}: route down (sonde-route)`)
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'service unavailable' } }))
      return
    }
    if (mention.includes('sonde-panne')) {
      console.log(`fake-llm call ${calls + 1}: provider failure (sonde-panne)`)
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'upstream db at 10.9.9.9 refused, trace PANNE-SONDE-7731', type: 'invalid_request_error' } }))
      return
    }
    const tag = tagOf(messages)
    // The prefix cache (prompt-cache-prefix): the first user message of a call,
    // by agent and channel; its common head with that agent's previous one, the
    // length of its static block (everything before its first part that changes
    // from one turn to the next: the channel's history), the fingerprint of its
    // first 300 characters (the space's preamble), and whether it opens with the
    // date line. Never the text.
    {
      const first = textOf(messages.find(message => message.role === 'user')?.content ?? '')
      const who = /Tu es @([a-z0-9-]+) \(/.exec(first)?.[1] ?? '-'
      // The agent's own line names its channel (« Tu es @x (Nom), un agent du canal #c. », or
      // vérificateur / synthèse / conseil « dans le canal #c. »): read there only, never from
      // a rule's prose (the memory rules mention « une note du canal #nom »).
      const where = /^Tu es @[a-z0-9-]+ \([^\n]*?\), [^\n]*?canal #([a-z0-9-]+)\.$/m.exec(first)?.[1] ?? '-'
      const key = `${who}#${where}`
      const before = previousFirst.get(key)
      let common = 0
      if (before !== undefined) while (common < before.length && common < first.length && before[common] === first[common]) common += 1
      previousFirst.set(key, first)
      const preamble = createHash('sha256').update(first.slice(0, 300)).digest('hex').slice(0, 12)
      // The stable block ends at the channel's history; the team's memory (memory PR 2)
      // comes last, after the message, so it never cuts the prefix the history shares.
      const staticEnd = first.indexOf('Messages récents du canal #')
      // Whether the static block is the same as that agent's previous one (a
      // context or a skill changed between two turns changes it, rightly).
      const staticPrint = staticEnd < 0 ? undefined : createHmac('sha256', STATIC_KEY).update(first.slice(0, staticEnd)).digest('hex')
      const staticBefore = previousStatic.get(key)
      if (staticPrint !== undefined) previousStatic.set(key, staticPrint)
      const staticSame = staticPrint === undefined || staticBefore === undefined ? '-' : String(staticPrint === staticBefore)
      // The tools as the engine sent them, in their order: the host's order, or not.
      const toolNames = (request.tools ?? []).map(tool => tool.function?.name ?? tool.name)
      const toolsSorted = toolNames.every((name, i) => i === 0 || toolOrder(toolNames[i - 1], name) <= 0)
      console.log(`fake-llm prompt-prefix @${who} #${where}: length=${first.length} common=${before === undefined ? '-' : common} static=${staticEnd < 0 ? '-' : staticEnd} staticSame=${staticSame} tools=${toolNames.length} toolsSorted=${toolsSorted} preamble=${preamble} dateFirst=${first.startsWith('Nous sommes le')}`)
      // The memory's probes the prompt carries (rehearsal memory-agent-rule): their markers alone, never a text.
      const probes = [...new Set(first.match(/MEMPROBE_[A-Z]+/g) ?? [])].sort()
      if (probes.length > 0) console.log(`fake-llm memprobe @${who} #${where}: ${probes.join(',')}`)
    }
    console.log(`fake-llm call ${calls}: ${req.method} ${req.url} model=${request.model} stream=${request.stream}`)
    // The tools this call offered the model, sorted: the rehearsal compares them
    // with the allow-list, exactly.
    const offered = (request.tools ?? []).map(tool => tool.function?.name ?? tool.name).sort()
    console.log(`fake-llm tools ${calls} ${tag}: ${JSON.stringify(offered)}`)
    // The tools a council's framing, position or critique was offered: none, ever.
    const prompted = messages.filter(message => message.role === 'user').map(message => textOf(message.content)).join('\n')
    const councilKind = prompted.includes("président d'un conseil") ? 'framing'
      : prompted.includes('Voici les positions des autres membres') ? 'critique'
        : prompted.includes('Prends position seul') ? 'position' : undefined
    if (councilKind !== undefined) console.log(`fake-llm council-tools ${calls} ${councilKind}: ${offered.length}`)
    // The reasoning effort each call sent, by kind of call (rehearse.sh
    // scaleway-reasoning-none): a Scaleway model reasons by default, billed,
    // unless the request says « none ».
    const kind = prompted.includes('You are now acting as a compaction engine') ? 'compaction'
      : prompted.includes('Donne ta réponse corrigée, complète, qui remplace la première') ? 'revision'
      : councilKind !== undefined ? `council-${councilKind}`
      : prompted.includes("chargé de trancher pour un conseil") ? 'council-synthesis'
        : prompted.includes(', vérificateur dans le canal #') ? 'verifier'
          : prompted.includes('est bloqué et te demande ton avis') ? 'help-peer'
            : prompted.includes("Tu as demandé de l'aide sur :") ? 'help-reading'
              : prompted.includes(', chargé de la synthèse dans le canal #') ? 'synthesis'
                : /Prépare le briefing (quotidien|du jour)/.test(prompted) ? 'briefing'
                  : prompted.includes('Tu travailles pour Duke Analytics.') ? 'mission'
                    : prompted.includes('pour une synthèse faite ensuite par un autre agent') ? (routeProbe ? 'worker-fallback' : 'worker')
                      : 'turn'
    console.log(`fake-llm effort ${calls} ${request.model} ${kind} ${request.reasoning_effort ?? '-'}`)
    // Qwen's chat template reasons by default (rehearse.sh qwen-template-off):
    // each call on the vLLM model logs what it asked of the template.
    const qwen = request.model === 'fake-qwen'
    if (qwen) console.log(`fake-llm template ${calls} ${kind} enable_thinking=${JSON.stringify(request.chat_template_kwargs?.enable_thinking ?? null)}`)
    // Only the last call of a probe carries every result: log them there once.
    const call = nextCall(messages, tag) ?? helpCall(messages) ?? memoryCall(messages) ?? machineCall(messages)
    if (call === undefined && tag !== '-') logResults(messages, tag)
    if (call === undefined) logMemoryResult(messages)
    // A template that leaks its thought, as the instance's did (27/11): every
    // answer of the vLLM model comes after an orphan « </think> », whatever the
    // request asked. The host must serve the answer alone (rehearse.sh
    // no-thought-served).
    const answer = qwen ? `je réfléchis à la réponse\n</think>\n\n${answerOf(messages)}` : answerOf(messages)
    if (qwen) console.log(`fake-llm leaked-thought ${calls}`)
    const userText = messages.filter(message => message.role === 'user').map(message => textOf(message.content)).join('\n')
    console.log(`fake-llm context ${calls}: ${contextOf(userText)}`)
    // A briefing on a space without facts server: its prompt must say so (rehearse.sh briefing-without-facts).
    if (userText.includes('workbench_facts (non monté sur cet espace)')) console.log(`fake-llm no-facts-note ${calls}`)
    // « sonde-marque-<mot> » in the message that mentions the agent (not in the
    // history): the drive reads what that very call was offered, and how many
    // skill blocks its prompt carried. No tool call follows (tag « - »).
    const marked = /sonde-marque-([a-z]+)/.exec(userText.split('Message qui te mentionne').at(1) ?? '')
    if (marked) console.log(`fake-llm marker ${calls} ${marked[1]}: skills=${(userText.match(/Compétence « /g) ?? []).length} tools=${JSON.stringify(offered)}`)
    // « sonde-lente »: a peer's advice comes only after a long while, so the drive
    // can restart the workbench while a help is open.
    const slow = (userText.includes('te demande ton avis') || userText.includes('Prends position seul')) && userText.includes('sonde-lente')
    const respond = () => {
      const created = Math.floor(Date.now() / 1000)
      if (request.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        const base = { id: `chatcmpl-${calls}`, object: 'chat.completion.chunk', created, model: request.model }
        // A call that asked « low » reasons, as a Scaleway model does (14th A): its thought
        // comes first, apart (reasoning_content), never in the answer (rehearse.sh no-thought-served).
        if (request.reasoning_effort === 'low') {
          res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'je pèse la demande' }, finish_reason: null }] })}\n\n`)
        }
        if (call === undefined) {
          res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: answer }, finish_reason: null }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
        } else {
          res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, ...call }] }, finish_reason: null }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`)
        }
        res.write(`data: ${JSON.stringify({ ...base, choices: [], usage: USAGE })}\n\n`)
        res.end('data: [DONE]\n\n')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      const thought = request.reasoning_effort === 'low' ? { reasoning_content: 'je pèse la demande' } : {}
      const message = call === undefined ? { role: 'assistant', content: answer, ...thought } : { role: 'assistant', content: null, tool_calls: [call], ...thought }
      res.end(JSON.stringify({
        id: `chatcmpl-${calls}`, object: 'chat.completion', created, model: request.model,
        choices: [{ index: 0, message, finish_reason: call === undefined ? 'stop' : 'tool_calls' }], usage: USAGE,
      }))
    }
    if (slow) {
      setTimeout(respond, 150_000)
      return
    }
    // « sonde-attente-<s> » in the message that mentions the agent (machine-run-bound.mjs,
    // pc-run-token-binds): a plain answer after s seconds, so a run holds the record that long.
    const held = /sonde-attente-(\d{1,3})/.exec(userText.split('Message qui te mentionne').at(1) ?? '')
    if (held !== null && call === undefined) {
      console.log(`fake-llm held ${calls}: ${held[1]} s`)
      setTimeout(respond, Number(held[1]) * 1000)
      return
    }
    respond()
  })
}).listen(8000, '0.0.0.0', () => { console.log('fake-llm listening on 8000') })
