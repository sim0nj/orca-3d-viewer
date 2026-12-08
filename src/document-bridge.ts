/**
 * Read-only bridge to the Orca document a custom editor was opened on.
 *
 * It only reads: `applyEdit` is never called, so simply opening a 3D file never marks the tab
 * dirty and a viewer can never overwrite the model. The bridge is written against a small
 * structural interface so the same code runs against `orca.document` in the frame and against
 * `mockEditorHost` in Node tests.
 */

import { detectModelFormat, type ModelFormat } from './format.ts'

export type DocumentContent =
  | { kind: 'bytes'; bytes: ArrayBuffer }
  | { kind: 'text'; text: string }

/** The parts of `orca.document` this bridge uses. */
export type DocumentSnapshot = {
  readonly version: number
  readonly readOnly: boolean
  readonly content: DocumentContent
  readonly fileType?: string
}

export type DocumentSource = {
  get(): Promise<DocumentSnapshot>
  onDidChange(handler: (document: DocumentSnapshot) => void): { dispose(): void }
}

export type ModelDocument = {
  version: number
  /** The file's bytes, ready for a loader. */
  bytes: ArrayBuffer
  fileType?: string
  format: ModelFormat | null
  byteLength: number
  readOnly: boolean
  /** The file changed outside the editor (or was replaced by Orca) after the first load. */
  isReload: boolean
  /** A 0-byte file: there is nothing to load. */
  empty: boolean
}

export type Disposable = { dispose(): void }

function toArrayBuffer(bytes: ArrayBuffer | ArrayBufferView): ArrayBuffer {
  if (bytes instanceof ArrayBuffer) {
    return bytes
  }
  const view = bytes as ArrayBufferView
  const copy = new Uint8Array(view.byteLength)
  copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength))
  return copy.buffer as ArrayBuffer
}

/** Turns one Orca document into what the viewer needs. Text documents are encoded as UTF-8. */
export function toModelDocument(snapshot: DocumentSnapshot, isReload: boolean): ModelDocument {
  const content = snapshot.content
  let bytes: ArrayBuffer
  if (content && content.kind === 'bytes') {
    bytes = toArrayBuffer(content.bytes)
  } else if (content && content.kind === 'text') {
    const encoded = new TextEncoder().encode(content.text)
    bytes = encoded.slice().buffer as ArrayBuffer
  } else {
    bytes = new ArrayBuffer(0)
  }
  const byteLength = bytes.byteLength
  return {
    version: snapshot.version,
    bytes,
    ...(snapshot.fileType === undefined ? {} : { fileType: snapshot.fileType }),
    format: detectModelFormat(bytes, snapshot.fileType),
    byteLength,
    readOnly: snapshot.readOnly,
    isReload,
    empty: byteLength === 0
  }
}

/**
 * Subscribes to the document and calls `onChange` once per new version.
 *
 * Orca's `onDidChange` replays the current document, and `get()` returns it too, so the same
 * version arrives twice on open; deduplicating by version keeps an initial open to one load.
 * The first document is `isReload: false`; every later one is a reload.
 */
export async function createDocumentBridge(
  source: DocumentSource,
  onChange: (document: ModelDocument) => void
): Promise<Disposable> {
  let disposed = false
  let lastVersion: number | null = null

  const handle = (snapshot: DocumentSnapshot): void => {
    if (disposed || !snapshot) {
      return
    }
    if (lastVersion !== null && snapshot.version <= lastVersion) {
      return
    }
    const isReload = lastVersion !== null
    lastVersion = snapshot.version
    onChange(toModelDocument(snapshot, isReload))
  }

  const subscription = source.onDidChange(handle)
  try {
    handle(await source.get())
  } catch {
    // Some clients only deliver the first document through onDidChange; keep waiting for it.
  }

  return {
    dispose(): void {
      if (disposed) {
        return
      }
      disposed = true
      subscription.dispose()
    }
  }
}
