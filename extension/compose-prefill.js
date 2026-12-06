/* global globalThis */
'use strict'
;(function () {
  const sh = () => globalThis.canaryShared
  const cs = () => globalThis.canaryComposeStore

  /** Automatic reply→matter prefill stays off (wrong-case risk). Canary→mailto uses pending-send. */
  const ENABLE_REPLY_PREFILL = false

  const prefillDoneForTab = new Set()
  const prefillTimersByTab = new Map()
  const lastRelatedByTab = new Map()
  /** Allow pending-send claim retries for a few seconds after compose opens (mailto race). */
  const pendingRetryDeadlineByTab = new Map()
  /** Canary mailto handoff. Longer rows are Outlook or a previous Apply, and must not bind a new message. */
  const MAILTO_PENDING_TTL_MS = 900 * 1000
  /** Covers the browser's Open Thunderbird prompt. Older mailto rows are leftovers. */
  const MAILTO_PENDING_FRESH_MS = 3 * 60 * 1000

  function classifyPendingSend(pending, now) {
    if (!pending || pending.active !== true || pending.case_id == null || pending.case_id === '') return 'absent'
    const exp = Date.parse(pending.expires_at || '')
    if (!Number.isFinite(exp)) return 'unknown'
    const age = (now == null ? Date.now() : now) - (exp - MAILTO_PENDING_TTL_MS)
    if (age < -60000) return 'long-lived'
    if (age <= MAILTO_PENDING_FRESH_MS) return 'fresh'
    if (age < MAILTO_PENDING_TTL_MS + 15000) return 'stale'
    return 'long-lived'
  }

  function isReplyOrForward(details) {
    if (!details || !details.type) return false
    const t = String(details.type).toLowerCase()
    if (t === 'new' || t === 'draft') return false
    return t === 'reply' || t === 'forward' || t.indexOf('reply') >= 0 || t.indexOf('forward') >= 0
  }

  function isDefiniteNonReplyCompose(details) {
    if (!details || !details.type) return false
    const t = String(details.type).toLowerCase()
    return t === 'new' || t === 'draft'
  }

  async function clearPendingSend(token, origin) {
    await sh().syncPendingSend(token, origin, null, null)
  }

  async function setPrefillStatus(ext, tabId, status) {
    if (tabId == null) return
    await cs().setTabState(ext, tabId, { prefillStatus: status || '' })
  }

  async function fetchCaseSummary(token, origin, caseId) {
    try {
      const res = await globalThis.canaryShared.secureFetch(sh().apiRoot(origin) + '/cases/' + encodeURIComponent(String(caseId)), {
        headers: sh().authHeaders(token),
      })
      const body = await res.json().catch(function () {
        return null
      })
      if (!res.ok || !body || typeof body !== 'object') return null
      return body
    } catch (_) {
      return null
    }
  }

  /**
   * When Canary web launches mailto, it PUTs /mail-plugin/pending-send with the matter.
   * Bind that matter to this compose tab and claim (clear) the pending row so a later blank
   * Write is not incorrectly linked.
   */
  async function clearStalePendingIfUnchanged(jwt, origin, pending) {
    const again = await sh().fetchPendingSend(jwt, origin)
    if (classifyPendingSend(again, Date.now()) !== 'stale') return
    if (String(again.case_id) !== String(pending.case_id)) return
    if (String(again.expires_at || '') !== String(pending.expires_at || '')) return
    await clearPendingSend(jwt, origin)
  }

  /**
   * Bind only a mailto handoff issued in the last few minutes.
   * A fresh handoff replaces an inherited pending matter. A stale mailto row is cleared.
   * A long-lived row is left for its owner and does not bind this message.
   * Returns 'bound', 'clear', or 'ignore'.
   */
  async function tryBindPendingSend(ext, tabId, jwt, origin, st) {
    const pending = await sh().fetchPendingSend(jwt, origin)
    const kind = classifyPendingSend(pending, Date.now())
    if (kind === 'stale') {
      await clearStalePendingIfUnchanged(jwt, origin, pending)
      return 'clear'
    }
    if (kind !== 'fresh') return 'ignore'
    if (st && st.userOverridden) return 'ignore'
    if (st && st.caseId && !st.prefilledFromPending && !st.prefilledFromReply) return 'ignore'
    if (st && st.composeAutoApplied && st.caseId && String(st.caseId) !== String(pending.case_id)) return 'ignore'
    if (st && st.caseId && String(st.caseId) === String(pending.case_id) && st.prefilledFromPending) {
      await clearPendingSend(jwt, origin)
      return 'bound'
    }

    const caseId = String(pending.case_id)
    const caseRow = await fetchCaseSummary(jwt, origin, caseId)
    const matterTitle =
      (caseRow && (caseRow.matter_description || caseRow.title || '').trim()) || ''
    await cs().setTabState(ext, tabId, {
      caseId: caseId,
      parentFileId: pending.source_file_id != null ? String(pending.source_file_id) : null,
      folder: '',
      userOverridden: false,
      prefilledFromPending: true,
      prefilledFromReply: false,
      composeAutoApplied: false,
      prefilledCaseNumber: (caseRow && caseRow.case_number) || '',
      prefilledClientName: (caseRow && caseRow.client_name) || '',
      prefilledMatterTitle: matterTitle,
      prefillStatus: 'pending-send',
    })
    await cs().setActiveComposeTab(ext, tabId)
    await clearPendingSend(jwt, origin)
    return 'bound'
  }

  async function dropInheritedPendingMatter(ext, tabId) {
    const current = await cs().getTabState(ext, tabId)
    if (!current.prefilledFromPending || current.userOverridden || current.composeAutoApplied) return
    await cs().setTabState(ext, tabId, {
      caseId: null,
      parentFileId: null,
      prefilledFromPending: false,
      prefillStatus: 'not-reply:new',
      prefilledCaseNumber: '',
      prefilledClientName: '',
      prefilledMatterTitle: '',
    })
  }

  async function resetComposeTabForManualMatter(ext, tabId, jwt, origin, status) {
    await cs().clearTabState(ext, tabId)
    if (jwt && origin) await clearPendingSend(jwt, origin)
    await setPrefillStatus(ext, tabId, status)
  }

  async function tryPrefillComposeTab(ext, tabId) {
    if (tabId == null) return false
    const key = String(tabId)

    if (!ext.compose || typeof ext.compose.getComposeDetails !== 'function') {
      await setPrefillStatus(ext, tabId, 'compose-api-unavailable')
      return false
    }

    let details = null
    try {
      details = await ext.compose.getComposeDetails(tabId)
    } catch (_) {
      await setPrefillStatus(ext, tabId, 'getComposeDetails-failed')
      return false
    }

    const relatedKey =
      details.relatedMessageId != null ? String(details.relatedMessageId) : ''
    if (lastRelatedByTab.get(key) !== relatedKey) {
      lastRelatedByTab.set(key, relatedKey)
      prefillDoneForTab.delete(key)
    }

    if (prefillDoneForTab.has(key)) return false

    const st = await cs().getTabState(ext, tabId)
    if (st.userOverridden) {
      prefillDoneForTab.add(key)
      return false
    }
    if (isDefiniteNonReplyCompose(details)) {
      const { jwt, origin } = await sh().getStoredAuth(ext)
      if (!jwt || !origin) {
        prefillDoneForTab.add(key)
        await setPrefillStatus(ext, tabId, 'not-signed-in')
        return false
      }
      const bound = await tryBindPendingSend(ext, tabId, jwt, origin, st)
      if (bound === 'bound') {
        prefillDoneForTab.add(key)
        pendingRetryDeadlineByTab.delete(key)
        return true
      }
      // Mailto can open before Canary's pending-send PUT lands — retry briefly, then stop.
      // An inherited pending matter is dropped if no fresh handoff arrives.
      if (!pendingRetryDeadlineByTab.has(key)) {
        pendingRetryDeadlineByTab.set(key, Date.now() + 6000)
      }
      if (Date.now() > pendingRetryDeadlineByTab.get(key)) {
        prefillDoneForTab.add(key)
        pendingRetryDeadlineByTab.delete(key)
        if (st.prefilledFromPending && !st.userOverridden && !st.composeAutoApplied) {
          await dropInheritedPendingMatter(ext, tabId)
        } else {
          await setPrefillStatus(ext, tabId, 'not-reply:new')
        }
      }
      return false
    }

    // Already bound (e.g. user opened the panel and confirmed) — do not re-claim.
    if (st.caseId && (st.prefilledFromPending || st.composeAutoApplied)) {
      prefillDoneForTab.add(key)
      return false
    }

    if (!isReplyOrForward(details)) {
      await setPrefillStatus(ext, tabId, 'waiting-type:' + (details.type || ''))
      return false
    }

    prefillDoneForTab.add(key)

    if (!ENABLE_REPLY_PREFILL) {
      const { jwt, origin } = await sh().getStoredAuth(ext)
      if (jwt && origin) {
        await resetComposeTabForManualMatter(ext, tabId, jwt, origin, 'reply-manual')
      } else {
        await cs().clearTabState(ext, tabId)
        await setPrefillStatus(ext, tabId, 'reply-manual')
      }
      return false
    }

    return false
  }

  function schedulePrefillAttempts(ext, tabId) {
    const key = String(tabId)
    const prev = prefillTimersByTab.get(key)
    if (prev) {
      for (let i = 0; i < prev.length; i++) clearTimeout(prev[i])
    }
    // Include a short delayed retry so Canary's pending-send PUT can win the race with mailto.
    const delays = [0, 400, 1000, 2500, 5000]
    const timers = delays.map(function (ms) {
      return setTimeout(function () {
        void tryPrefillComposeTab(ext, tabId)
      }, ms)
    })
    prefillTimersByTab.set(key, timers)
  }

  function registerComposePrefill(ext) {
    if (!ext.compose) return
    if (ext.compose.onComposeStateChanged) {
      ext.compose.onComposeStateChanged.addListener(function (tab) {
        if (!tab || tab.id == null) return
        schedulePrefillAttempts(ext, tab.id)
      })
    }
    if (ext.tabs && ext.tabs.onCreated) {
      ext.tabs.onCreated.addListener(function (tab) {
        if (!tab || tab.id == null || tab.type !== 'messageCompose') return
        schedulePrefillAttempts(ext, tab.id)
      })
    }
    if (ext.storage && ext.storage.onChanged) {
      ext.storage.onChanged.addListener(function (changes, area) {
        if (area !== 'local') return
        if (!changes || !changes.canary_jwt) return
        const jwt = changes.canary_jwt.newValue
        if (!jwt) return
        void (async function () {
          const active = await cs().getActiveComposeTab(ext)
          if (active != null) {
            prefillDoneForTab.delete(String(active))
            schedulePrefillAttempts(ext, active)
          }
        })()
      })
    }
    if (ext.tabs && ext.tabs.onRemoved) {
      ext.tabs.onRemoved.addListener(function (tabId) {
        const key = String(tabId)
        prefillDoneForTab.delete(key)
        lastRelatedByTab.delete(key)
        pendingRetryDeadlineByTab.delete(key)
        const prev = prefillTimersByTab.get(key)
        if (prev) {
          for (let i = 0; i < prev.length; i++) clearTimeout(prev[i])
          prefillTimersByTab.delete(key)
        }
        void cs().clearTabState(ext, tabId)
        void (async function () {
          const active = await cs().getActiveComposeTab(ext)
          if (active != null && String(active) === String(tabId)) await cs().setActiveComposeTab(ext, null)
        })()
      })
    }
  }

  globalThis.canaryPendingSend = {
    classifyPendingSend: classifyPendingSend,
    MAILTO_PENDING_TTL_MS: MAILTO_PENDING_TTL_MS,
    MAILTO_PENDING_FRESH_MS: MAILTO_PENDING_FRESH_MS,
  }

  const ext = sh().getGecko()
  if (ext) registerComposePrefill(ext)
})()
