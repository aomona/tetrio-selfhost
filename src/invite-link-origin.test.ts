import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { patchInviteLinkOrigin } from './client'

function gameSource(): string {
  const snapshot = JSON.parse(readFileSync('.tetrio-selfhost/client.json', 'utf8')) as {
    client: { scripts: Array<{ path: string; source: string }> }
  }
  const script = snapshot.client.scripts.find((entry) => entry.path.includes('tetrio'))
  if (!script) throw new Error('game bundle missing from snapshot')
  return script.source
}

describe('invite link origin patch', () => {
  test('room and replay copy use the opened origin', () => {
    const result = patchInviteLinkOrigin(gameSource())
    expect(result.applied).toBe(true)
    expect(result.code).toContain('Oi(`${location.origin}/${xt("roomid").innerHTML}`,"link")')
    expect(result.code).toContain('Oi(`${location.origin}/#${e.target.textContent}`,"replay link")')
    // Pasted links accept both upstream tetr.io and the current origin.
    expect(result.code).toContain('t.startsWith(location.origin+"/#")')
    expect(result.code).toContain('.replace(location.origin+"/#","")')
    expect(result.code).toContain('.replace(location.origin+"/","")')
    // Tweet bodies point at the opened origin too.
    expect(result.code).toContain('${location.origin}/#R:${e.id}')
  })

  test('fail-closed on unknown layouts', () => {
    expect(patchInviteLinkOrigin('console.log(1)').applied).toBe(false)
  })
})
