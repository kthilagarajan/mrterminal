import { useEffect, useState } from 'react'
import { renderSVG } from 'uqr'
import type { RemoteState } from '@shared/remote/protocol'
import { Icon } from './Icon'
import { setState, useStore } from './store'

const SETUP_URL = 'https://github.com/kthilagarajan/mrterminal/blob/main/relay/README.md'

function when(iso?: string): string {
  if (!iso) return 'never'
  const d = new Date(iso)
  const mins = Math.round((Date.now() - d.getTime()) / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins} min ago`
  if (mins < 24 * 60) return `${Math.round(mins / 60)} h ago`
  return d.toLocaleDateString()
}

function relayText(r: RemoteState): string {
  if (!r.enabled) return 'Off'
  switch (r.relay) {
    case 'online':
      return 'On · connected to your relay'
    case 'connecting':
      return 'On · connecting to your relay…'
    case 'error':
      return `On · ${r.error ?? 'cannot reach the relay'}`
    default:
      return 'Off'
  }
}

/** Run an IPC call and show its error under the panel. */
function useAction(): [string | null, (work: () => Promise<RemoteState>) => void] {
  const [error, setError] = useState<string | null>(null)
  return [
    error,
    (work) => {
      setError(null)
      work()
        .then((remote) => setState({ remote }))
        .catch((err: Error) => setError(err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')))
    }
  ]
}

function Pairing({ pairing }: { pairing: NonNullable<RemoteState['pairing']> }) {
  const [, act] = useAction()
  const [name, setName] = useState(pairing.pending?.name ?? '')
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  useEffect(() => setName(pairing.pending?.name ?? ''), [pairing.pending?.name])

  if (pairing.pending) {
    const code = pairing.pending.code
    return (
      <div className="phone-pair">
        <div className="phone-code">
          {code.slice(0, 3)} {code.slice(3)}
        </div>
        <p>A phone scanned the code. Allow it only if it shows the same six digits.</p>
        <label className="field">
          <span>Name for this phone</span>
          <input type="text" value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <div className="dialog-actions">
          <button className="btn" onClick={() => act(() => window.api.remote.answerPairing(false, name))}>
            Deny
          </button>
          <button className="btn btn-primary" onClick={() => act(() => window.api.remote.answerPairing(true, name))}>
            Allow
          </button>
        </div>
      </div>
    )
  }

  const left = Math.max(0, Math.round((pairing.expiresAt - now) / 1000))
  return (
    <div className="phone-pair">
      <div className="phone-qr" dangerouslySetInnerHTML={{ __html: renderSVG(pairing.url, { border: 2 }) }} />
      <p>
        Scan this with your phone’s camera. It works once and expires in {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}.
      </p>
      <div className="dialog-actions">
        <button className="btn" onClick={() => act(() => window.api.remote.cancelPairing())}>
          Cancel
        </button>
      </div>
    </div>
  )
}

/** Settings → Phone: the relay, the on/off switch, pairing and the paired phones. */
export function PhonePanel() {
  const remote = useStore((s) => s.remote)
  const [error, act] = useAction()
  const [relay, setRelay] = useState(remote?.relayUrl ?? '')
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null)
  useEffect(() => setRelay(remote?.relayUrl ?? ''), [remote?.relayUrl])
  if (!remote) return null

  const saveRelay = (): void => {
    if (relay.trim() !== remote.relayUrl) act(() => window.api.remote.setRelay(relay))
  }

  return (
    <div className="phone-panel">
      {remote.pairing && <Pairing pairing={remote.pairing} />}

      <p className="muted small">
        Use these terminals from your phone’s browser, through a relay on your own Cloudflare account. Everything is
        encrypted between this computer and the phone; the relay cannot read it. <a href={SETUP_URL}>Set up the relay</a>
      </p>

      <label className="field">
        <span>Relay address</span>
        <input
          type="url"
          spellCheck={false}
          placeholder="https://mrterminal-relay.you.workers.dev"
          data-tooltip="The address wrangler printed when you deployed the relay"
          value={relay}
          onChange={(e) => setRelay(e.target.value)}
          onBlur={saveRelay}
          onKeyDown={(e) => e.key === 'Enter' && saveRelay()}
        />
      </label>

      <div className="field">
        <span>Phone access</span>
        <label className="check" data-tooltip="Connect to the relay so paired phones can reach these terminals">
          <input type="checkbox" checked={remote.enabled} onChange={(e) => act(() => window.api.remote.enable(e.target.checked))} />
          <span className={`phone-status phone-status-${remote.enabled ? remote.relay : 'off'}`} />
          {relayText(remote)}
        </label>
        {remote.enabled && <small className="muted">While it is on, this computer does not go to sleep, so phones can reach it.</small>}
      </div>

      {!remote.pairing && (
        <div>
          <button
            className="btn btn-primary"
            disabled={!remote.relayUrl}
            data-tooltip={remote.relayUrl ? 'Show a QR code to scan with your phone' : 'Add your relay address first'}
            onClick={() => act(() => window.api.remote.pair())}
          >
            <Icon name="phone" /> Pair a phone
          </button>
        </div>
      )}

      {error && <p className="phone-error">{error}</p>}

      <div className="field">
        <span>Paired phones</span>
        {remote.phones.length === 0 && <small className="muted">None yet.</small>}
        {remote.phones.map((phone) => (
          <div key={phone.id} className="phone-row">
            <span className={phone.connected ? 'phone-dot phone-dot-on' : 'phone-dot'} />
            <div className="phone-row-name">
              {renaming?.id === phone.id ? (
                <input
                  type="text"
                  autoFocus
                  value={renaming.name}
                  onChange={(e) => setRenaming({ id: phone.id, name: e.target.value })}
                  onBlur={() => {
                    act(() => window.api.remote.rename(phone.id, renaming.name))
                    setRenaming(null)
                  }}
                  onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
                />
              ) : (
                <button className="link-btn" data-tooltip="Rename" onClick={() => setRenaming({ id: phone.id, name: phone.name })}>
                  {phone.name}
                </button>
              )}
              <small className="muted">
                {phone.connected ? 'Connected now' : `Last seen ${when(phone.lastSeen)}`} · paired {new Date(phone.pairedAt).toLocaleDateString()}
              </small>
            </div>
            {phone.connected && (
              <button className="btn" data-tooltip="Close its connection; it can connect again" onClick={() => act(() => window.api.remote.disconnect(phone.id))}>
                Disconnect
              </button>
            )}
            <button
              className="btn btn-danger"
              data-tooltip="Remove this phone; it can no longer connect"
              onClick={() => confirm(`Remove ${phone.name}? It will no longer be able to connect.`) && act(() => window.api.remote.remove(phone.id))}
            >
              Remove
            </button>
          </div>
        ))}
      </div>

      <div className="field">
        <span>Lost a phone?</span>
        <div>
          <button
            className="btn btn-danger"
            data-tooltip="Remove every phone and make new keys; old pairing codes stop working"
            onClick={() =>
              confirm('Remove every paired phone and make new keys? Each phone will need to be paired again.') &&
              act(() => window.api.remote.reset())
            }
          >
            Reset phone access
          </button>
        </div>
        <small className="muted">Removes every phone and makes new keys, so old pairings and QR codes stop working.</small>
      </div>
    </div>
  )
}

/** In the top bar while a phone is connected or waiting to be allowed. */
export function PhoneButton() {
  const remote = useStore((s) => s.remote)
  if (!remote?.enabled) return null
  const connected = remote.phones.filter((p) => p.connected)
  const waiting = !!remote.pairing?.pending
  if (!connected.length && !waiting) return null
  return (
    <button
      className={waiting ? 'btn btn-phone btn-phone-waiting' : 'btn btn-phone'}
      data-tooltip={waiting ? 'A phone is waiting to be allowed' : `Connected: ${connected.map((p) => p.name).join(', ')}\nClick to manage phones`}
      onClick={() => setState({ settingsOpen: true, settingsTab: 'phone' })}
    >
      <Icon name="phone" /> {waiting ? 'Allow phone?' : connected.length === 1 ? connected[0].name : `${connected.length} phones`}
    </button>
  )
}
