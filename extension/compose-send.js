/* global globalThis */
'use strict'
;(function () {
  const SEND_SNAPSHOT_KEY = 'canary_compose_send_snapshot'
  /** @type {Map<string, object>} */
  const composeDetailsByTab = new Map()
  const attachmentsByTab = new Map()

  const shared = function () {
    return globalThis.canaryShared
  }
  const store = function () {
    return globalThis.canaryComposeStore
  }

  async function readSendSnapshot(ext, tabId) {
    if (!ext || !ext.storage || !ext.storage.session) return null
    const st = await ext.storage.session.get(SEND_SNAPSHOT_KEY)
    const row = st && st[SEND_SNAPSHOT_KEY]
    if (!row || !row.caseId) return null
    if (tabId != null && row.tabId != null && String(row.tabId) !== String(tabId)) return null
    return row
  }

  async function clearSendSnapshot(ext) {
    if (!ext || !ext.storage || !ext.storage.session) return
    await ext.storage.session.remove(SEND_SNAPSHOT_KEY)
  }

  async function resolveSendContext(ext, jwt, origin, tabId) {
    const sh = shared()
    const cs = store()
    let tabState = await cs.getTabState(ext, tabId)
    if (tabState.fileOnSend === false) return { caseId: '', tabState, snapshot: null }
    let caseId = tabState.caseId ? String(tabState.caseId) : ''

    const snapshot = await readSendSnapshot(ext, tabId)
    if (snapshot) {
      if (!caseId && snapshot.caseId) caseId = String(snapshot.caseId)
      tabState = Object.assign({}, tabState, snapshot.tabState || {})
    }

    const pending = await sh.fetchPendingSend(jwt, origin)
    const classify = globalThis.canaryPendingSend && globalThis.canaryPendingSend.classifyPendingSend
    const pendingKind = classify ? classify(pending, Date.now()) : 'ignore'
    if (pendingKind === 'fresh' && pending && pending.case_id) {
      if (!caseId) caseId = String(pending.case_id)
    }

    if (!caseId && tabId == null) {
      const activeId = await cs.getActiveComposeTab(ext)
      if (activeId != null) {
        tabState = await cs.getTabState(ext, activeId)
        if (tabState.fileOnSend === false) return { caseId: '', tabState, snapshot: null }
        caseId = tabState.caseId ? String(tabState.caseId) : ''
      }
    }

    return { caseId, tabState, snapshot }
  }

  async function resolveSentMessageHeaders(ext, sendInfo, snapshot) {
    const sh = shared()
    let msgs = (sendInfo && sendInfo.messages) || []
    if (msgs.length) return msgs

    const headerMid =
      (sendInfo && sendInfo.headerMessageId) ||
      (snapshot && snapshot.details && snapshot.details.headerMessageId) ||
      ''
    if (headerMid) {
      msgs = await sh.queryMessagesByHeaderMessageId(ext, headerMid)
      if (msgs.length) return msgs
    }
    return []
  }

  async function fileSentHeader(ext, token, origin, caseId, tabState, header) {
    const sh = shared()
    if (!header) throw new Error('No sent message header to file.')
    const msgId = sh.messageIdForApi(header.id)
    if (msgId == null) throw new Error('Sent message has no id.')
    if (!ext.messages || typeof ext.messages.getRaw !== 'function') {
      throw new Error('messages.getRaw is not available.')
    }
    const raw = await ext.messages.getRaw(msgId)
    const blob = sh.rawToBlob(raw)
    const subj = (header.subject && String(header.subject).trim()) || 'sent-message'
    const filename = sh.sanitizeFilename(subj) + '.eml'
    const imapRefs = await sh.resolveImapRefs(ext, header)
    let internetMid = header.headerMessageId ? String(header.headerMessageId).trim() : ''
    if (!internetMid && ext.messages && typeof ext.messages.getFull === 'function') {
      try {
        const full = await ext.messages.getFull(msgId, { decodeHeaders: true })
        internetMid = sh.extractMessageIdFromHeaders(full && full.headers)
      } catch (_) {
        /* optional */
      }
    }
    const uploaded = await sh.uploadCaseFile({
      token,
      origin,
      caseId,
      blob,
      filename,
      folder: tabState.folder || '',
      parentFileId: null,
      precedentId: tabState.precedentId || null,
      caseContactId: tabState.caseContactId || null,
      globalContactId: tabState.globalContactId || null,
      imapRefs,
      internetMessageId: internetMid || null,
    })
    if (globalThis.canaryPendingFileTags) await globalThis.canaryPendingFileTags.trackSent({ jwt: token, origin }, caseId, Object.assign({}, header, { headerMessageId: internetMid || header.headerMessageId }), uploaded, subj, tabState.prefilledCaseNumber || '')
    else if (uploaded && ['clean','unscanned'].includes(uploaded.scan_state)) await sh.recordFiledTbMessage(ext, header.id, caseId, String(uploaded.id), internetMid)
    return { header: header, uploaded: uploaded, internetMessageId: internetMid || null }
  }

  async function fileSyntheticSentMessage(ext, token, origin, caseId, tabState, details, headerMessageId, attachments) {
    const sh = shared()
    const eml = sh.buildSyntheticEmlFromComposeDetails(details, headerMessageId, attachments)
    const blob = new Blob([eml], { type: 'message/rfc822' })
    const subj = (details && details.subject && String(details.subject).trim()) || 'sent-message'
    const filename = sh.sanitizeFilename(subj) + '.eml'
    const uploaded = await sh.uploadCaseFile({
      token,
      origin,
      caseId,
      blob,
      filename,
      folder: tabState.folder || '',
      parentFileId: null,
      precedentId: tabState.precedentId || null,
      caseContactId: tabState.caseContactId || null,
      globalContactId: tabState.globalContactId || null,
      imapRefs: null,
      internetMessageId: headerMessageId || null,
    })
    if (globalThis.canaryPendingFileTags) await globalThis.canaryPendingFileTags.trackSent({ jwt: token, origin }, caseId, null, uploaded, subj, tabState.prefilledCaseNumber || '')
    return { header: null, uploaded: uploaded, internetMessageId: headerMessageId || null }
  }

  async function captureSentCompose(ext, jwt, origin, caseId, tabState, sendInfo, snapshot, tabId) {
    const sh = shared()
    if (sendInfo && sendInfo.error) {
      throw new Error(String(sendInfo.error))
    }
    if (sendInfo && sendInfo.mode === 'sendLater') {
      throw new Error('Send later is not supported for automatic filing.')
    }

    let headers = await resolveSentMessageHeaders(ext, sendInfo, snapshot)
    const composeDetails =
      (sendInfo && sendInfo.details) ||
      (tabId != null ? composeDetailsByTab.get(String(tabId)) : null) ||
      (snapshot && snapshot.details) ||
      null
    const headerMessageId =
      (sendInfo && sendInfo.headerMessageId) ||
      (composeDetails && composeDetails.headerMessageId) ||
      null

    if (headers.length) {
      try {
        return await fileSentHeader(ext, jwt, origin, caseId, tabState, headers[0])
      } catch (rawErr) {
        console.warn('Canary: could not read sent message raw source, trying synthetic .eml:', rawErr)
      }
    }

    if (composeDetails) {
      const attachments = attachmentsByTab.get(String(tabId)) || (snapshot && snapshot.attachments)
      if (!Array.isArray(attachments)) {
        throw new Error('Complete attachment snapshot unavailable; sent message was not filed.')
      }
      const filed = await fileSyntheticSentMessage(
        ext,
        jwt,
        origin,
        caseId,
        tabState,
        composeDetails,
        headerMessageId,
        attachments,
      )
      if (headerMessageId) {
        headers = await sh.queryMessagesByHeaderMessageId(ext, headerMessageId)
        if (headers.length) {
          filed.header = headers[0]
        }
      }
      if (!filed.internetMessageId && headerMessageId) {
        filed.internetMessageId = headerMessageId
      }
      return filed
    }

    throw new Error('Could not locate the sent message to file.')
  }

  function registerComposeListeners() {
    const ext = shared().getGecko()
    if (!ext || !ext.compose) return
    store().registerComposeTabTracking(ext)

    if (ext.compose.onBeforeSend) {
      ext.compose.onBeforeSend.addListener(async function (tab, details) {
        const tabId = tab && tab.id
        if (tabId == null) return
        composeDetailsByTab.delete(String(tabId))
        attachmentsByTab.delete(String(tabId))
        try {
          const sh = shared()
          const { jwt, origin } = await sh.getStoredAuth(ext)
          if (!jwt || !origin) return
          const ctx = await resolveSendContext(ext, jwt, origin, tabId)
          if (!ctx.caseId) return
          const attachments = []
          for (const row of await ext.compose.listAttachments(tabId)) {
            const file = await ext.compose.getAttachmentFile(row.id)
            const bytes = new Uint8Array(await file.arrayBuffer())
            let binary = ''
            for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
            attachments.push({ name: row.name || file.name, type: file.type, base64: btoa(binary) })
          }
          // Await capture while the compose window and attachment files still exist.
          await ext.storage.session.set({ [SEND_SNAPSHOT_KEY]: {
            tabId, caseId: ctx.caseId, tabState: ctx.tabState, details, attachments, at: Date.now(),
          } })
          composeDetailsByTab.set(String(tabId), details)
          attachmentsByTab.set(String(tabId), attachments)
        } catch (e) {
          console.warn('Canary: send cancelled because complete filing snapshot failed:', e)
          if (ext.notifications) await ext.notifications.create({ type: 'basic',
            title: 'Canary could not prepare filing', message: 'Message not sent. Check attachments and try again.' }).catch(() => {})
          return { cancel: true }
        }
      })
    }

    if (!ext.compose.onAfterSend) return

    ext.compose.onAfterSend.addListener(function (tab, sendInfo) {
      void (async function () {
        const sh = shared()
        const cs = store()
        const tabId = tab && tab.id
        try {
          const { jwt, origin } = await sh.getStoredAuth(ext)
          if (!jwt || !origin) {
            console.warn('Canary onAfterSend: not signed in.')
            return
          }
          const ctx = await resolveSendContext(ext, jwt, origin, tabId)
          const caseId = ctx.caseId
          if (!caseId) {
            console.warn('Canary onAfterSend: no matter selected (tab state and pending-send empty).')
            return
          }
          await captureSentCompose(
            ext,
            jwt,
            origin,
            caseId,
            ctx.tabState,
            sendInfo,
            ctx.snapshot,
            tabId,
          )
          await globalThis.canaryShared.secureFetch(sh.apiRoot(origin) + '/mail-plugin/pending-send', {
            method: 'DELETE',
            headers: sh.authHeaders(jwt),
          }).catch(() => {})
          await clearSendSnapshot(ext)
          if (tabId != null) {
            composeDetailsByTab.delete(String(tabId))
            attachmentsByTab.delete(String(tabId))
            await cs.clearTabState(ext, tabId)
          }
        } catch (e) {
          console.warn('Canary onAfterSend capture failed:', e)
        }
      })()
    })
  }

  if (!globalThis.__canaryComposeSendRegistered) {
    globalThis.__canaryComposeSendRegistered = true
    registerComposeListeners()
  }
})()
