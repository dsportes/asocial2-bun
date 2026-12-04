import * as webpush from 'web-push'
// import { sendPushNotification, WebPushError } from '@mmmike/web-push/send'
import { encode } from '@msgpack/msgpack'

import Log from './log'
import config from '../config'
// import { Util } from './util'
import { keyToB64 } from './b64'
import { Operation, ImpactedSub } from './operation'
import { $Subs } from './documents'
import type { AbstractOperation } from './types'
import { DBabstract } from './DBabstract'
import { DbConnector } from './base'

/*
const vapidKeys = webpush.generateVAPIDKeys()
Log.debug(vapidKeys.publicKey, vapidKeys.privateKey)
*/

/* Pour une sessionId, notifications à publier:
- son entête : sub, title, url
- Pour chaque def: son "message" à popper dans le browser (ou '')
*/
type notif = {
  // sub: webpush.PushSubscription
  sub: string
  title: string
  url: string
  defs: any // key: def, value: msg ou ''
  // { def1:msg1, def2:'' ... } liste les defs souscrites par la sessionId à notifier.
}

/*
const vapid = { 
  publicKey: config.keys['vapid_public_key'],
  privateKey: config.keys['vapid_private_key'], 
  subject: "mailto:admin@example.com"
}
*/

/* Un "publisher" est créé pour chaque opération.
Il a une entrée par sessionId devant être notifiée.
*/
export class Publisher implements AbstractOperation {
  static objToB64 (obj: any) : string {
    return !obj ? '' : keyToB64(Buffer.from(encode(obj)))
  }

  opName: string
  result: any
  args: any
  toNotif: Map<string, notif> // key: sessionId value: notif (ci-dessus)
  op: Operation
  dbConnector?: DbConnector
  db: DBabstract | null = null
  svc: string
  org: string
  now : number
  sessionNotifs: string[]
  sessionId: string = ''

  setRes(prop: string, val: any) : void {}

  constructor (op: Operation) {
    this.toNotif = new Map()
    this.op = op
    this.dbConnector = this.op.dbConnector
    this.opName = this.op.opName
    this.now = this.op.now
    this.svc = op.svc
    this.org = op.org
    this.sessionNotifs = []
    this.sessionId = op.sessionId || ''
  }

  async buildMessage (notif: notif, sessionId?: string) : Promise<any> {
    /* Construit UN message par session 
    Le message n'est pas envoyé à la session en cours qui recevra l'info
    en retour d'opération */
    const lines : string[] = []
    const defs : string[] = []
    for(const def in notif.defs) {
      const s = notif.defs[def]
      if (s) lines.push(s)
      defs.push(def)
    }

    // async incrHeartBeatCount (svc: string, org: string, sessionId: string) : Promise<string> {
    const hbc = sessionId && this.db ? await this.db.incrHeartBeatCount(this.svc, this.org, sessionId) : ''

    /* buf : objet "message" sérialisé en base64
    const message = {
      org: 'demo'
      title: 'myApp - demo', 
      body: 'Chat reçu',
      url: 'http...'
      defs: 'a/v/c c/d/e ...' - définitions séparées par un espace
    }
    */
    const m: any = {
      svc: this.svc,
      org: this.org,
      now: this.now,
      title: notif.title,
      url: notif.url,
      body: lines.join('\n'),
      defs: defs.join(' ')
    }
    if (hbc) m['hbc'] = hbc
    return m
  }

  async getSessionNotifs () : Promise<string> {
    const notif = this.toNotif.get(this.sessionId)
    if (!notif) return ''
    const message = await this.buildMessage(notif)
    return Publisher.objToB64(message)
  }

  /* ImpactedSub : contient la liste des documents créés / mis à jour / supprimés d'une opération
  afin que le publisher rechercher les souscriptions correspondantes à notifier.
  Map : 
  - key: clazz/pk - identifiant du document
  - value: ImpactedSub { clazz, pk, colls }
    - colls:  Map: 
      - key: nom collection (colName) 
      - value: colValues 
  publish est invoqué par l'opération pour chaque ImpactedSub.
  */
  async publish (is: ImpactedSub) {
    // Souscriptions à la collection des documents
    await this.doSids($Subs.def0(is.docCl))

    // Souscriptions au document
    await this.doSids($Subs.def1(is.docCl, is.pk))

    // Souscriptions aux sous-collections
    for(const [colName, values] of is.colls) {
      for (const colValue of values) 
        await this.doSids($Subs.def2(is.docCl, colName, colValue))
    }
  }

  /* Récupère toutes les sessions ayant souscrit à cette définition.
  Pour chacune, créé / complète la liste des souscriptions à notifier:
  */
  async doSids (def: string) : Promise<void> {
    const sessionIds = await $Subs.getSessionIds(this.op, def)
    if (sessionIds.size) for(const sessionId of sessionIds) {
      const subs = !this.op.cache ? null : (await this.op.cache.getDoc('Subs', { sessionId }) as unknown) as $Subs
      if (!subs) return // cette session n'a pas de souscription
      if (subs.defs.indexOf(def) === -1) return // cette session n'a pas (encore) de souscription à notifier

      let tn: notif | undefined = this.toNotif.get(sessionId)
      if (!tn) tn = {
        url: subs.url,
        title: subs.title,
        sub: JSON.parse(subs.subJSON), // as webpush.PushSubscription
        defs: {}, // les defs de la souscription à notifier
      }
      const msg = subs.msgs[def] || ''
      tn.defs[def] = msg
      this.toNotif.set(sessionId, tn)
    }
  }

  async sendNotifications() {
    if (this.dbConnector) await this.dbConnector.getConnexion(this, this.org)
    for(const [sessionId, notif] of this.toNotif) {
      if (sessionId !== this.sessionId)
      try {
        const message = await this.buildMessage(notif, sessionId)
        const buf = Publisher.objToB64(message)
        // console.log(buf)
        // @ts-expect-error
        await webpush.sendNotification(notif.sub, buf, { TTL: 0 })
        /*
        const delivered = await sendPushNotification(
          JSON.parse(notif.sub), // PushSubscriptionData from the client
          { title: message.title, body: buf, url: message.url },
          vapid
        )
        */
      } catch (error: any) {
        Log.error('sendNotification: ' + error.toString())
      }
    }
  }

}
