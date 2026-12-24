/** The window: shows the program's state, and asks its gestures (src/bridge.ts). Text only, never markup. */
(() => {
  const mndt = window.mndt
  const el = id => document.getElementById(id)
  const text = (id, value) => { el(id).textContent = value ?? '' }

  const STATES = {
    connecting: 'Connexion en cours…', online: 'Ce PC est relié', paused: 'Ce PC est en pause', offline: 'Hors ligne, nouvel essai en cours',
    outdated: 'Mets à jour mndt : demande la nouvelle version à ton administrateur',
    suspended: 'Ton accès à cet espace est suspendu. Ce PC sera de nouveau relié dès qu’il sera rétabli', unknown: 'L’espace ne reconnaît plus ce PC : coupe-le, puis relie-le de nouveau',
  }
  const NOTICES = {
    refused: 'La demande a été refusée.', expired: 'Le code a expiré. Demande-en un nouveau.',
    unreachable: 'L’espace ne répond pas. Vérifie l’adresse et ta connexion.',
    'no-vault': 'Le coffre de Windows n’est pas disponible sur ce compte : ce PC ne peut pas être relié.',
    revoked: 'Ce PC a été coupé depuis ton espace.', 'not-finished': 'La liaison n’a pas abouti. Recommence.',
    'wrong-space': 'L’espace a répondu pour un autre compte : ce PC a refusé la connexion.', address: 'Cette adresse n’est pas valide.',
  }
  const EVENTS = {
    linked: 'PC relié', unlinked: 'PC coupé ici', revoked: 'PC coupé depuis l’espace', connected: 'Connecté', disconnected: 'Déconnecté',
    paused: 'Mis en pause', resumed: 'Pause terminée', ping: 'L’espace a vérifié que ce PC répond', refused: 'Demande refusée par ce PC',
  }

  let shown
  let current

  function notice(key) {
    el('notice').hidden = key === undefined
    text('notice', key === undefined ? '' : NOTICES[key] ?? '')
  }

  function render(state) {
    const { link } = state
    current = link
    const section = link.pairing?.member !== undefined ? 'ask'
      : link.pairing !== undefined ? 'code'
        : link.member !== undefined ? 'linked'
          : link.state === 'connecting' ? 'waiting' : 'unlinked'
    for (const id of ['unlinked', 'waiting', 'code', 'ask', 'linked']) el(id).hidden = id !== section
    notice(link.notice)
    if (link.pairing !== undefined) {
      const { code, digits, expiresAt, member, name } = link.pairing
      text('code-text', code)
      text('code-until', new Date(expiresAt).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }))
      const spaced = `${digits.slice(0, 3)} ${digits.slice(3)}`
      text('digits', spaced)
      text('ask-digits', spaced)
      text('ask-member', member)
      text('ask-name', name)
      text('ask-origin', link.origin)
    }
    if (section === 'linked') {
      text('state', STATES[link.state])
      text('member', link.member)
      text('name', link.name)
      text('origin', link.origin)
      text('pause', link.state === 'paused' ? 'Reprendre' : 'Mettre en pause')
    } else el('cut-sure').hidden = true
    // Refuse is what a key pressed too soon does.
    if (section === 'ask' && shown !== 'ask') el('refuse').focus()
    shown = section
    el('startup').checked = state.startsWithSystem
    text('version', state.version)
  }

  async function history() {
    const rows = (await mndt.activity()).map((entry) => {
      const row = document.createElement('li')
      row.textContent = `${new Date(entry.at).toLocaleString('fr-FR')} : ${EVENTS[entry.event] ?? entry.event}`
      return row
    })
    el('activity').replaceChildren(...rows)
  }

  el('pair-form').addEventListener('submit', async (event) => {
    event.preventDefault()
    if (!await mndt.pair(el('address').value)) notice('address')
  })
  for (const button of document.querySelectorAll('[data-cancel]')) button.addEventListener('click', () => { void mndt.cancelPairing() })
  // The name on the screen is what is accepted.
  el('accept').addEventListener('click', () => { void mndt.accept(el('ask-member').textContent) })
  el('pause').addEventListener('click', () => { void mndt.pause(current.state !== 'paused') })
  el('cut').addEventListener('click', () => { el('cut-sure').hidden = false; el('cut-no').focus() })
  el('cut-no').addEventListener('click', () => { el('cut-sure').hidden = true })
  el('cut-yes').addEventListener('click', () => { void mndt.unlink() })
  el('startup').addEventListener('change', (event) => { void mndt.startWithSystem(event.target.checked) })
  el('history').addEventListener('toggle', () => { if (el('history').open) void history() })
  el('clear').addEventListener('click', async () => { await mndt.clearActivity(); await history() })

  mndt.onState(render)
  void mndt.state().then(render)
})()
