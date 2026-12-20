import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes, createECDH} from 'node:crypto'
import * as push from 'web-push'

test('creates an encrypted VAPID notification without network access',()=>{
  const keys=push.generateVAPIDKeys()
  const client=createECDH('prime256v1')
  push.setVapidDetails('https://github.com/berkulutas/rail',keys.publicKey,keys.privateKey)
  const sub={endpoint:'https://web.push.apple.com/example',keys:{auth:randomBytes(16).toString('base64url'),p256dh:client.generateKeys().toString('base64url')}}
  const message=JSON.stringify({title:'Rail',body:'Travel alerts are connected.'})
  const request=push.generateRequestDetails(sub,message,{TTL:90,urgency:'high',timeout:8000})
  assert.equal(request.headers.TTL,90)
  assert.equal(request.headers['Content-Encoding'],'aes128gcm')
  assert.ok(request.headers.Authorization.startsWith('vapid '))
  assert.ok(!request.body.includes(message))
})
