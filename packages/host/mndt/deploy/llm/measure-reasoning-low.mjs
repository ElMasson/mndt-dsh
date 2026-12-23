#!/usr/bin/env node
// Measures what « low » reasoning costs a drafting call (14th A), on the space's
// drafting model, against « none »: ten questions of the kind the team asks, each
// asked once at each effort. Time, tokens (reasoning tokens apart) and euros per
// call, at the prices of prices.json.
//
// Without --pay it calls nothing: it prints the plan, the number of calls and the
// most they can cost (every call billed at its whole input and its output cap).
// With --pay it stops before a call that could pass that bound, whatever happens.
//
//   node measure-reasoning-low.mjs                 # the plan, no call
//   (on the server, the key where it already is: the instance's model.env, read by docker)
//   docker run --rm --env-file $L/model.env --entrypoint node mndt-workbench:local \
//     /app/packages/host/mndt/deploy/llm/measure-reasoning-low.mjs --pay
//
// The key is SCW_GENAPI_KEY (or the file MNDT_MEASURE_KEY_FILE names), read at run time, never printed; the answers
// are not printed either (they may carry the questions' figures): only sizes.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const MODEL = process.env.MNDT_MEASURE_MODEL ?? 'deepseek-v4.1-flash'
const ROUTE = `scaleway-genapi/${MODEL}`
const EFFORTS = ['none', 'low']
/** Each call's output cap: a drafting call's own (runner.ts RESERVED_OUTPUT_TOKENS is higher; this measure keeps it short). */
const MAX_TOKENS = Number(process.env.MNDT_MEASURE_MAX_TOKENS ?? 2000)
/** An upper bound of a text's tokens: one token per 2.5 characters (French, accents), never under. */
const tokensAtMost = text => Math.ceil(text.length / 2.5)

const SYSTEM = [
  'Tu es @assistant, un agent de l’espace de travail d’une entreprise de conseil en données (La Réunion).',
  'Tu tutoies, sauf si le canal ou la demande dit « vous ». Tu réponds court : une phrase pour une question simple.',
  'Tu ne prétends jamais avoir consulté un outil que tu n’as pas ; tu dis ce qui te manque.',
].join('\n')

const QUESTIONS = [
  'Résume en trois points ce qu’on attend d’un rapport mensuel de trésorerie pour un dirigeant de PME.',
  'Un client demande pourquoi son tableau de bord affiche 12 % de marge en mars et 9 % en avril alors que le chiffre d’affaires monte. Quelles hypothèses vérifier, dans quel ordre ?',
  'Rédige un mail court pour relancer une facture de 4 800 € échue depuis 30 jours, ton cordial, sans menace.',
  'Quelle différence entre un entrepôt de données et un lac de données, pour un directeur financier, en deux phrases ?',
  'On a 3 consultants et 5 missions la semaine prochaine, dont 2 urgentes. Propose une façon de trancher les priorités.',
  'Bonjour, tu peux me dire quel jour on est ?',
  'Le canal dit : « Client Orange, on vouvoie. » Écris au client que la livraison du lot 2 glisse d’une semaine, et pourquoi en une phrase.',
  'Liste les questions à poser en premier rendez-vous à un DSI qui veut « mettre de l’IA » dans ses rapports.',
  'Vérifie ce calcul : 3 factures de 1 250 € HT, TVA 8,5 % (La Réunion), total TTC 4 068,75 €. Juste ou faux ?',
  'Propose un plan en 5 étapes pour migrer des rapports Excel vers Power BI sans casser les habitudes de l’équipe.',
]

const prices = JSON.parse(readFileSync(join(here, 'prices.json'), 'utf8')).models ?? {}
const price = prices[ROUTE]
if (price === undefined || price === null || typeof price.input !== 'number' || typeof price.output !== 'number') {
  console.error(`no price for ${ROUTE} in prices.json: nothing measured`)
  process.exit(1)
}
const eurOf = (input, output) => (input * price.input + output * price.output) / 1_000_000

const plan = QUESTIONS.flatMap((question, index) => EFFORTS.map(effort => ({ index, question, effort })))
const boundOf = call => eurOf(tokensAtMost(SYSTEM) + tokensAtMost(call.question) + 20, MAX_TOKENS)
const bound = plan.reduce((sum, call) => sum + boundOf(call), 0)
console.log(`plan: ${QUESTIONS.length} questions × ${EFFORTS.length} efforts (${EFFORTS.join(', ')}) = ${plan.length} calls on ${ROUTE}, output cap ${MAX_TOKENS} tokens each`)
console.log(`at most ${bound.toFixed(4)} € (every call billed at its whole input and its whole cap, at ${price.input} € / ${price.output} € per million tokens in / out)`)

if (!process.argv.includes('--pay')) {
  console.log('no call made: rerun with --pay, SCW_PROJECT_ID and SCW_GENAPI_KEY to measure')
  process.exit(0)
}
const project = process.env.SCW_PROJECT_ID
const keyFile = process.env.MNDT_MEASURE_KEY_FILE
const key = (process.env.SCW_GENAPI_KEY ?? (keyFile === undefined || keyFile === '' ? '' : readFileSync(keyFile, 'utf8'))).trim()
if (project === undefined || project === '' || key === '') {
  console.error('--pay needs SCW_PROJECT_ID and SCW_GENAPI_KEY (or MNDT_MEASURE_KEY_FILE): nothing measured')
  process.exit(1)
}
const url = `https://api.scaleway.ai/${project}/v1/chat/completions`

let spent = 0
const rows = []
for (const call of plan) {
  // Never a call that could pass the bound announced.
  if (spent + boundOf(call) > bound + 1e-9) { console.error('stopped: the next call could pass the announced bound'); break }
  const started = Date.now()
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: call.question }],
      max_tokens: MAX_TOKENS,
      reasoning_effort: call.effort,
      stream: false,
    }),
  }).catch(error => ({ ok: false, status: 0, statusText: String(error?.message ?? error) }))
  const ms = Date.now() - started
  if (!response.ok) {
    // A refused call may still be billed: count it at its bound.
    spent += boundOf(call)
    rows.push({ ...call, ms, failed: `${response.status} ${response.statusText}` })
    continue
  }
  const body = await response.json()
  const usage = body.usage ?? {}
  const input = usage.prompt_tokens ?? 0
  const output = usage.completion_tokens ?? 0
  const reasoning = usage.completion_tokens_details?.reasoning_tokens ?? 0
  const eur = eurOf(input, output)
  spent += eur
  const message = body.choices?.[0]?.message ?? {}
  rows.push({ ...call, ms, input, output, reasoning, eur, answerChars: (message.content ?? '').length, finish: body.choices?.[0]?.finish_reason })
}

console.log('\nq  effort  ms     in    out   reasoning  answer-chars  finish   €')
for (const row of rows) {
  if (row.failed !== undefined) { console.log(`${String(row.index + 1).padEnd(2)} ${row.effort.padEnd(7)} ${String(row.ms).padEnd(6)} failed: ${row.failed}`); continue }
  console.log(`${String(row.index + 1).padEnd(2)} ${row.effort.padEnd(7)} ${String(row.ms).padEnd(6)} ${String(row.input).padEnd(5)} ${String(row.output).padEnd(5)} ${String(row.reasoning).padEnd(10)} ${String(row.answerChars).padEnd(13)} ${String(row.finish).padEnd(8)} ${row.eur.toFixed(5)}`)
}
for (const effort of EFFORTS) {
  const done = rows.filter(row => row.effort === effort && row.failed === undefined)
  if (done.length === 0) continue
  const mean = pick => done.reduce((sum, row) => sum + pick(row), 0) / done.length
  console.log(`${effort}: ${done.length} calls, mean ${Math.round(mean(row => row.ms))} ms, ${Math.round(mean(row => row.output))} output tokens (${Math.round(mean(row => row.reasoning))} reasoning), ${mean(row => row.eur).toFixed(5)} € per call; capped (length): ${done.filter(row => row.finish === 'length').length}`)
}
console.log(`spent at most ${spent.toFixed(4)} € of the ${bound.toFixed(4)} € announced`)
