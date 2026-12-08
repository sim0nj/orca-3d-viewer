/**
 * Editor entry point: wires Orca's read-only document to the Three.js viewer and the chrome.
 *
 * The document is only ever read. A viewer never calls `applyEdit`, so opening a model never
 * marks the tab dirty and a 3D file can never be overwritten by simply looking at it.
 */

import './styles.css'

import { createDocumentBridge, type Disposable, type ModelDocument } from '../../src/document-bridge.ts'
import { createTranslator, type MessageKey, type Translate } from '../../src/i18n.ts'
import { ModelLoadError, disposeObject, loadModel, revokeBlobUrls, type LoadedModel } from './loaders.ts'
import { ViewerUI } from './ui.ts'
import { ModelViewer, type ColorScheme } from './viewer.ts'

function currentScheme(): ColorScheme {
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light'
}

const translator = createTranslator(typeof orca !== 'undefined' ? orca.locale : undefined)

function describeError(
  error: unknown,
  document: ModelDocument | null,
  t: Translate
): { message: string; detail?: string } {
  const format = (document?.format ?? '').toUpperCase()
  if (error instanceof ModelLoadError) {
    const detail = error.detail
    const vars: Record<string, string> = { format, files: detail ?? '', extension: detail ?? '' }
    const messageKey: MessageKey =
      error.messageKey === 'error.parse' && !detail ? 'error.parse' : error.messageKey
    return { message: t(messageKey, vars), ...(detail ? { detail } : {}) }
  }
  const detail = error instanceof Error ? error.message : String(error)
  return { message: t('error.parse', { format }), detail }
}

function releaseModel(model: LoadedModel): void {
  disposeObject(model.root)
  revokeBlobUrls(model.blobUrls)
}

function boot(): void {
  const root = document.getElementById('root')
  if (!root) {
    return
  }

  const t = translator
  let ui: ViewerUI | null = null
  let currentDocument: ModelDocument | null = null
  let bridge: Disposable | null = null
  let themeSub: Disposable | null = null
  let loadToken = 0
  let disposed = false

  let viewer: ModelViewer
  try {
    viewer = new ModelViewer({
      colorScheme: currentScheme(),
      onState: (state) => ui?.sync(state),
      onContextRestored: () => {
        if (currentDocument) {
          void handleDocument({ ...currentDocument, isReload: true })
        }
      }
    })
  } catch (error) {
    const card = document.createElement('div')
    card.className = 'error-card'
    card.style.display = ''
    const title = document.createElement('h2')
    title.className = 'error-title'
    title.textContent = t('error.title')
    const message = document.createElement('p')
    message.className = 'error-message'
    message.textContent = t('app.noWebgl')
    const detail = document.createElement('pre')
    detail.className = 'error-detail-text'
    detail.textContent = error instanceof Error ? error.message : String(error)
    card.append(title, message, detail)
    root.append(card)
    return
  }

  ui = new ViewerUI({
    host: root,
    viewer,
    t,
    onSnapshot: () => {
      void saveSnapshot()
    }
  })

  /**
   * Captures and saves in one synchronous step: Orca's save dialog has to be opened while the
   * click's transient user activation is still valid, so the PNG bytes are read straight off the
   * canvas instead of awaiting `toBlob()` + `blob.arrayBuffer()`.
   */
  function saveSnapshot(): void {
    if (!ui || disposed) {
      return
    }
    const data = viewer.snapshotBytes()
    if (!data) {
      ui.setError(t('error.snapshot'))
      return
    }
    const files = typeof orca !== 'undefined' ? orca.files : undefined
    if (!files) {
      ui.showToast(t('error.saveAsUnavailable'))
      return
    }
    const buffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer
    try {
      void files
        .saveAs({
          suggestedName: 'model-snapshot.png',
          mimeType: 'image/png',
          data: buffer
        })
        .then((result) => {
          ui?.showToast(result.status === 'saved' ? t('status.saved') : t('status.cancelled'))
        })
        .catch(() => {
          ui?.setError(t('error.snapshot'))
        })
    } catch {
      ui.setError(t('error.snapshot'))
    }
  }

  async function handleDocument(document: ModelDocument): Promise<void> {
    if (!ui || disposed) {
      return
    }
    currentDocument = document
    const token = (loadToken += 1)
    const chrome = ui
    chrome.setError(null)

    if (document.empty) {
      chrome.setLoading(false)
      chrome.setError(t('app.empty'))
      return
    }
    if (!document.format) {
      chrome.setLoading(false)
      chrome.setError(t('app.unsupported'))
      return
    }
    if (!document.isReload) {
      chrome.setLoading(true, t('app.loading'))
    }

    try {
      const model = await loadModel(document.bytes, document.format)
      // A pagehide or a newer document may have torn the viewer down while parsing; never hand
      // GPU objects or blob URLs to a disposed viewer.
      if (disposed || !ui || token !== loadToken) {
        releaseModel(model)
        return
      }
      viewer.setModel(model, document.isReload)
      chrome.setModel(model, document.format, document.fileType)
      chrome.setLoading(false)
      if (document.isReload) {
        chrome.flashReloaded()
      }
    } catch (error) {
      if (token !== loadToken) {
        return
      }
      chrome.setLoading(false)
      const described = describeError(error, document, t)
      // `orca plugin logs` keeps this for diagnosing a file the viewer could not read.
      console.error('[viewer-3d] could not load the model:', error)
      chrome.setError(described.message, described.detail)
      if (document.isReload) {
        chrome.showToast(t('status.reloadFailed'))
      }
    }
  }

  // Theme changes restyle in place; Orca updates the class and the tokens before it emits.
  if (typeof orca !== 'undefined') {
    themeSub = orca.on('theme', (payload) => {
      if (!disposed) {
        viewer.setColorScheme(payload.colorScheme)
      }
    })
  }

  // Teardown is registered before the early returns below, so a viewer that never got a
  // document bridge (no `orca.document`) still frees its canvas, GPU context and listeners.
  window.addEventListener('pagehide', () => {
    if (disposed) {
      return
    }
    // Tear down in dependency order and invalidate any load still in flight first.
    disposed = true
    loadToken += 1
    themeSub?.dispose()
    themeSub = null
    bridge?.dispose()
    bridge = null
    viewer.dispose()
    ui?.dispose()
    ui = null
  })

  const documentApi = typeof orca !== 'undefined' ? orca.document : undefined
  if (!documentApi) {
    ui.setError(t('app.unsupported'))
    return
  }

  createDocumentBridge(documentApi, (document) => {
    void handleDocument(document)
  })
    .then((created) => {
      // The page may already be gone by the time the bridge finishes subscribing.
      if (disposed) {
        created.dispose()
        return
      }
      bridge = created
    })
    .catch((error: unknown) => {
      if (disposed) {
        return
      }
      ui?.setLoading(false)
      ui?.setError(t('app.unsupported'), error instanceof Error ? error.message : String(error))
    })
}

boot()
