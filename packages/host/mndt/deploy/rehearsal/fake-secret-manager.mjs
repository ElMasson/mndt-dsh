// A stand-in for Scaleway's Secret Manager, for the rehearsal only: the two routes the
// workbench's vault reader calls (src/connections/vault-key.ts), over HTTPS (the reader
// refuses any other scheme; its certificate is the rehearsal's own, trusted by the workbench
// through NODE_EXTRA_CA_CERTS):
//   GET /secret-manager/v1beta1/regions/<region>/secrets/<id>/versions?status=enabled&page=N&page_size=M
//   GET /secret-manager/v1beta1/regions/<region>/secrets/<id>/versions/<latest|revision>/access
// It holds one enabled version (revision 1) whose data is FAKE_SM_KEY_B64 (32 bytes),
// answers 401 without the right X-Auth-Token (FAKE_SM_TOKEN) and 404 for another secret
// (FAKE_SM_SECRET_ID) or region. Its log names each call's path, never a header nor a value.
//   node fake-secret-manager.mjs   (port FAKE_SM_PORT, default 8443; FAKE_SM_CERT and FAKE_SM_KEY: PEM files)
import { readFileSync } from 'node:fs'
import { createServer } from 'node:https'

const token = process.env.FAKE_SM_TOKEN ?? ''
const secretId = process.env.FAKE_SM_SECRET_ID ?? ''
const region = process.env.FAKE_SM_REGION ?? 'fr-par'
const data = process.env.FAKE_SM_KEY_B64 ?? ''
if (token === '' || secretId === '' || Buffer.from(data, 'base64').length !== 32) {
  console.error('fake-sm: FAKE_SM_TOKEN, FAKE_SM_SECRET_ID and FAKE_SM_KEY_B64 (32 bytes) are required')
  process.exit(2)
}
const base = `/secret-manager/v1beta1/regions/${region}/secrets/${secretId}/versions`

/** @param response - the answer. @param status - its status. @param body - its JSON body. */
const send = (response, status, body) => {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}

createServer({ cert: readFileSync(process.env.FAKE_SM_CERT ?? ''), key: readFileSync(process.env.FAKE_SM_KEY ?? '') }, (request, response) => {
  const url = new URL(request.url ?? '/', 'http://fake-sm')
  const answer = (status, body) => {
    console.log(`fake-sm ${request.method} ${url.pathname} ${status}`)
    send(response, status, body)
  }
  if (request.method !== 'GET') return answer(405, { message: 'method not allowed' })
  if (request.headers['x-auth-token'] !== token) return answer(401, { message: 'authentication is denied', type: 'denied_authentication' })
  if (url.pathname === base) {
    return answer(200, { versions: [{ revision: 1, secret_id: secretId, status: 'enabled' }], total_count: 1 })
  }
  if (url.pathname === `${base}/latest/access` || url.pathname === `${base}/1/access`) {
    return answer(200, { secret_id: secretId, revision: 1, data })
  }
  return answer(404, { message: 'resource is not found', type: 'not_found' })
}).listen(Number(process.env.FAKE_SM_PORT ?? 8443), () => { console.log('fake-sm listening') })
