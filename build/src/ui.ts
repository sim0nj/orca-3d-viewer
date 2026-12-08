/**
 * The editor chrome: HUD, floating toolbar, inspector drawer, hints, loading and error states.
 * Plain DOM, no framework, styled entirely with Orca's `--orca-*` design tokens.
 */

import type { ModelFormat } from '../../src/format.ts'
import { formatByteSize, formatCount } from '../../src/format.ts'
import type { MessageKey, Translate } from '../../src/i18n.ts'
import type { LoadedModel, SceneNodeInfo } from './loaders.ts'
import type { ModelViewer, ViewerState } from './viewer.ts'
import type { CameraPreset } from '../../src/camera-math.ts'

type Attrs = {
  class?: string
  text?: string
  title?: string
  html?: string
  type?: string
  role?: string
  label?: string
  value?: string
  min?: string
  max?: string
  step?: string
  checked?: boolean
  disabled?: boolean
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs = {},
  children: (Node | string)[] = []
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (attrs.class) node.className = attrs.class
  if (attrs.text !== undefined) node.textContent = attrs.text
  if (attrs.title) node.title = attrs.title
  if (attrs.html !== undefined) node.innerHTML = attrs.html
  if (attrs.type) node.setAttribute('type', attrs.type)
  if (attrs.role) node.setAttribute('role', attrs.role)
  if (attrs.label) node.setAttribute('aria-label', attrs.label)
  if (attrs.value !== undefined && 'value' in node) (node as HTMLInputElement).value = attrs.value
  if (attrs.min !== undefined && 'min' in node) (node as HTMLInputElement).min = attrs.min
  if (attrs.max !== undefined && 'max' in node) (node as HTMLInputElement).max = attrs.max
  if (attrs.step !== undefined && 'step' in node) (node as HTMLInputElement).step = attrs.step
  if (attrs.checked && 'checked' in node) (node as HTMLInputElement).checked = true
  if (attrs.disabled && 'disabled' in node) (node as HTMLButtonElement).disabled = true
  for (const child of children) node.append(child)
  return node
}

const ICONS = {
  fit: 'M4 9V5a1 1 0 0 1 1-1h4M15 4h4a1 1 0 0 1 1 1v4M20 15v4a1 1 0 0 1-1 1h-4M9 20H5a1 1 0 0 1-1-1v-4',
  wireframe:
    'M12 3 3 8v8l9 5 9-5V8l-9-5Zm0 0v18M3 8l9 5 9-5M3 16l9-3 9 3',
  grid: 'M4 4h16v16H4zM4 9.33h16M4 14.67h16M9.33 4v16M14.67 4v16',
  axes: 'M5 19V5m0 14h14M5 19l4-4M19 19l-4-4M5 5l3 3',
  bounds: 'M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3M8 8h8v8H8z',
  rotate: 'M20 12a8 8 0 1 1-2.34-5.66M20 4v4h-4',
  snapshot: 'M4 8h3l1.5-2h7L17 8h3v11H4zM12 16.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z',
  inspector: 'M4 5h16v14H4zM15 5v14',
  close: 'M6 6l12 12M18 6 6 18',
  play: 'M8 5l12 7-12 7V5Z',
  pause: 'M8 5h3v14H8zM14 5h3v14h-3z',
  eye: 'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Zm9.5 2.6a2.6 2.6 0 1 0 0-5.2 2.6 2.6 0 0 0 0 5.2Z',
  eyeOff: 'M4 4l16 16M9.5 9.7A2.7 2.7 0 0 0 12 14.4c.7 0 1.4-.3 1.9-.8M6.4 6.9C4 8.5 2.5 12 2.5 12S6 18.5 12 18.5c1.6 0 3-.5 4.2-1.2M17.4 15.2c2-1.5 3.1-3.2 3.1-3.2S18 5.5 12 5.5c-.6 0-1.2.1-1.7.2'
} as const

function icon(name: keyof typeof ICONS): HTMLSpanElement {
  const span = el('span', { class: 'icon' })
  span.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="${ICONS[name]}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`
  return span
}

const PRESETS: readonly CameraPreset[] = ['iso', 'front', 'right', 'top', 'back']
const PRESET_KEYS: Record<CameraPreset, MessageKey> = {
  iso: 'camera.iso',
  front: 'camera.front',
  right: 'camera.right',
  top: 'camera.top',
  back: 'camera.back',
  left: 'camera.left',
  bottom: 'camera.bottom'
}

export type UIContext = {
  host: HTMLElement
  viewer: ModelViewer
  t: Translate
  onSnapshot: () => void
}

/** Everything the editor draws around the 3D canvas. */
export class ViewerUI {
  readonly root: HTMLDivElement
  private readonly viewer: ModelViewer
  private readonly t: Translate
  private readonly onSnapshot: () => void

  private readonly formatBadge: HTMLSpanElement
  private readonly statTriangles: HTMLSpanElement
  private readonly statSize: HTMLSpanElement
  private readonly warningPill: HTMLButtonElement
  private readonly toolbar: HTMLDivElement
  private readonly inspector: HTMLElement
  private readonly infoGrid: HTMLDListElement
  private readonly warningList: HTMLDivElement
  private readonly animationSection: HTMLElement
  private readonly clipSelect: HTMLSelectElement
  private readonly playButton: HTMLButtonElement
  private readonly timeSlider: HTMLInputElement
  private readonly timeLabel: HTMLSpanElement
  private readonly speedSelect: HTMLSelectElement
  private readonly treeHost: HTMLDivElement
  private readonly loadingOverlay: HTMLDivElement
  private readonly loadingLabel: HTMLSpanElement
  private readonly errorCard: HTMLDivElement
  private readonly errorMessage: HTMLParagraphElement
  private readonly errorDetail: HTMLDetailsElement
  private readonly errorDetailText: HTMLPreElement
  private readonly reloadBadge: HTMLDivElement
  private readonly toast: HTMLDivElement
  private readonly toggleButtons = new Map<string, HTMLButtonElement>()
  private readonly presetButtons = new Map<CameraPreset, HTMLButtonElement>()
  private readonly projectionButton: HTMLButtonElement
  private readonly lightingSelect: HTMLSelectElement
  private readonly backgroundSelect: HTMLSelectElement
  private readonly resizeObserver: ResizeObserver | null
  private readonly onKeyDown = (event: KeyboardEvent): void => this.handleKey(event)
  private badgeTimer: number | null = null
  private toastTimer: number | null = null
  private inspectorOpen = false
  private lastPlaying: boolean | null = null
  private warnings: string[] = []

  constructor(context: UIContext) {
    this.viewer = context.viewer
    this.t = context.t
    this.onSnapshot = context.onSnapshot

    this.root = el('div', { class: 'app' })
    context.host.append(this.root)

    const canvasHost = el('div', { class: 'canvas-host' })
    this.root.append(canvasHost)

    // ---- HUD (top left)
    this.formatBadge = el('span', { class: 'format-badge', text: '—' })
    this.statTriangles = el('span', { class: 'hud-stat', text: '' })
    this.statSize = el('span', { class: 'hud-stat', text: '' })
    this.warningPill = el('button', {
      class: 'hud-warning',
      type: 'button',
      title: '',
      label: ''
    })
    this.warningPill.append(icon('axes'), el('span', { class: 'hud-warning-dot' }))
    this.warningPill.style.display = 'none'
    this.warningPill.addEventListener('click', () => this.setInspectorOpen(true))
    const hud = el('div', { class: 'hud' }, [
      this.formatBadge,
      el('span', { class: 'hud-divider' }),
      this.statTriangles,
      this.statSize,
      this.warningPill
    ])
    this.root.append(hud)

    // ---- Toolbar (top right)
    this.toolbar = el('div', { class: 'toolbar' })
    const cameraGroup = el('div', { class: 'tb-group' })
    for (const preset of PRESETS) {
      const button = el('button', {
        class: 'tb-chip',
        type: 'button',
        text: this.t(presetKeys(preset)).replace(/^./, (c) => c.toUpperCase()),
        title: `${this.t(presetKeys(preset))} (${
          preset === 'iso' ? '0 / R' : preset === 'front' ? '1' : preset === 'right' ? '2' : preset === 'top' ? '3' : '4'
        })`,
        label: this.t(presetKeys(preset))
      })
      button.addEventListener('click', () => this.viewer.setPreset(preset))
      this.presetButtons.set(preset, button)
      cameraGroup.append(button)
    }
    this.projectionButton = el('button', {
      class: 'tb-btn',
      type: 'button',
      title: `${this.t('toolbar.projection')} (P)`,
      label: this.t('toolbar.projection')
    })
    this.projectionButton.append(icon('fit'))
    this.projectionButton.addEventListener('click', () => this.viewer.toggleProjection())
    cameraGroup.append(this.projectionButton)
    this.toolbar.append(cameraGroup)

    const toggleGroup = el('div', { class: 'tb-group' })
    const toggle = (
      key: string,
      iconName: keyof typeof ICONS,
      messageKey: MessageKey,
      shortcut: string,
      action: () => void,
      active: () => boolean
    ): HTMLButtonElement => {
      const button = el('button', {
        class: 'tb-btn',
        type: 'button',
        title: `${this.t(messageKey)} (${shortcut})`,
        label: this.t(messageKey)
      })
      button.append(icon(iconName))
      button.addEventListener('click', action)
      this.toggleButtons.set(key, button)
      button.classList.toggle('is-on', active())
      toggleGroup.append(button)
      return button
    }

    toggle('wireframe', 'wireframe', 'toolbar.wireframe', 'W', () => this.viewer.toggleWireframe(), () => this.viewer.getState().wireframe)
    toggle('grid', 'grid', 'toolbar.grid', 'G', () => this.viewer.setGrid(!this.viewer.getState().grid), () => this.viewer.getState().grid)
    toggle('axes', 'axes', 'toolbar.axes', 'X', () => this.viewer.setAxes(!this.viewer.getState().axes), () => this.viewer.getState().axes)
    toggle('bounds', 'bounds', 'toolbar.bounds', 'B', () => this.viewer.setBounds(!this.viewer.getState().bounds), () => this.viewer.getState().bounds)
    toggle('rotate', 'rotate', 'toolbar.rotate', 'Space', () => this.viewer.toggleAutoRotate(), () => this.viewer.getState().autorotate)

    const snapshotButton = el('button', {
      class: 'tb-btn',
      type: 'button',
      title: this.t('toolbar.snapshot'),
      label: this.t('toolbar.snapshot')
    })
    snapshotButton.append(icon('snapshot'))
    snapshotButton.addEventListener('click', () => this.onSnapshot())
    toggleGroup.append(snapshotButton)

    const inspectorButton = el('button', {
      class: 'tb-btn',
      type: 'button',
      title: `${this.t('toolbar.inspector')} (I)`,
      label: this.t('toolbar.inspector')
    })
    inspectorButton.append(icon('inspector'))
    inspectorButton.addEventListener('click', () => this.setInspectorOpen(!this.inspectorOpen))
    this.toggleButtons.set('inspector', inspectorButton)
    toggleGroup.append(inspectorButton)
    this.toolbar.append(toggleGroup)

    const styleGroup = el('div', { class: 'tb-group tb-group-select' })
    this.lightingSelect = el('select', {
      class: 'tb-select',
      title: this.t('toolbar.lighting'),
      label: this.t('toolbar.lighting')
    })
    for (const [value, key] of [
      ['studio', 'lighting.studio'],
      ['bright', 'lighting.bright'],
      ['dramatic', 'lighting.dramatic'],
      ['flat', 'lighting.flat']
    ] as const) {
      this.lightingSelect.append(el('option', { text: this.t(key), value }))
    }
    this.lightingSelect.addEventListener('change', () => {
      this.viewer.setLighting(this.lightingSelect.value as 'studio' | 'bright' | 'dramatic' | 'flat')
    })
    this.backgroundSelect = el('select', {
      class: 'tb-select',
      title: this.t('toolbar.background'),
      label: this.t('toolbar.background')
    })
    for (const [value, key] of [
      ['auto', 'background.auto'],
      ['dark', 'background.dark'],
      ['light', 'background.light'],
      ['checker', 'background.checker']
    ] as const) {
      this.backgroundSelect.append(el('option', { text: this.t(key), value }))
    }
    this.backgroundSelect.addEventListener('change', () => {
      this.viewer.setBackground(this.backgroundSelect.value as 'auto' | 'dark' | 'light' | 'checker')
    })
    styleGroup.append(this.lightingSelect, this.backgroundSelect)
    this.toolbar.append(styleGroup)
    this.root.append(this.toolbar)

    // ---- Inspector (right)
    this.inspector = el('aside', { class: 'inspector', label: this.t('inspector.title') })
    const header = el('div', { class: 'inspector-header' }, [
      el('h2', { class: 'inspector-title', text: this.t('inspector.title') })
    ])
    const closeButton = el('button', {
      class: 'tb-btn',
      type: 'button',
      title: this.t('inspector.close'),
      label: this.t('inspector.close')
    })
    closeButton.append(icon('close'))
    closeButton.addEventListener('click', () => this.setInspectorOpen(false))
    header.append(closeButton)
    this.infoGrid = el('dl', { class: 'info-grid' })
    this.warningList = el('div', { class: 'warning-list' })
    this.treeHost = el('div', { class: 'tree-host' })

    this.animationSection = el('section', { class: 'inspector-section' })
    const animationTitle = el('h3', { class: 'section-title', text: this.t('inspector.animation') })
    this.clipSelect = el('select', { class: 'tb-select', label: this.t('animation.clip') })
    this.clipSelect.addEventListener('change', () => this.viewer.selectClip(Number(this.clipSelect.value)))
    this.playButton = el('button', {
      class: 'tb-btn',
      type: 'button',
      title: this.t('animation.play'),
      label: this.t('animation.play')
    })
    this.playButton.append(icon('play'))
    this.playButton.addEventListener('click', () => this.viewer.togglePlayback())
    this.timeSlider = el('input', {
      class: 'time-slider',
      type: 'range',
      min: '0',
      max: '1',
      step: '0.01',
      value: '0',
      label: this.t('animation.time')
    })
    this.timeSlider.addEventListener('input', () => this.viewer.seek(Number(this.timeSlider.value)))
    this.timeLabel = el('span', { class: 'time-label', text: '0.00s' })
    this.speedSelect = el('select', { class: 'tb-select', label: this.t('animation.speed') })
    for (const speed of [0.5, 1, 2]) {
      this.speedSelect.append(el('option', { text: `${speed}x`, value: String(speed) }))
    }
    this.speedSelect.value = '1'
    this.speedSelect.addEventListener('change', () => this.viewer.setSpeed(Number(this.speedSelect.value)))
    const animationRow = el('div', { class: 'animation-row' }, [this.playButton, this.timeSlider, this.timeLabel])
    const animationOptions = el('div', { class: 'animation-options' }, [
      el('span', { class: 'field-label', text: `${this.t('animation.clip')}` }),
      this.clipSelect,
      el('span', { class: 'field-label', text: `${this.t('animation.speed')}` }),
      this.speedSelect
    ])
    this.animationSection.append(animationTitle, animationRow, animationOptions)
    this.animationSection.style.display = 'none'

    this.inspector.append(
      header,
      el('section', { class: 'inspector-section' }, [
        el('h3', { class: 'section-title', text: this.t('inspector.model') }),
        this.infoGrid
      ]),
      el('section', { class: 'inspector-section' }, [
        el('h3', { class: 'section-title', text: this.t('inspector.scene') }),
        this.warningList,
        this.treeHost
      ]),
      this.animationSection
    )
    this.root.append(this.inspector)

    // ---- hints
    const hints = el('div', { class: 'hints' }, [
      el('span', { text: this.t('hint.orbit') }),
      el('span', { class: 'hint-dot', text: '·' }),
      el('span', { text: this.t('hint.zoom') }),
      el('span', { class: 'hint-dot', text: '·' }),
      el('span', { text: this.t('hint.pan') })
    ])
    this.root.append(hints)

    // ---- overlays
    this.loadingOverlay = el('div', { class: 'overlay loading-overlay' }, [
      el('div', { class: 'spinner' }),
      (this.loadingLabel = el('span', { class: 'loading-label', text: this.t('app.loading') }))
    ])
    this.root.append(this.loadingOverlay)

    this.errorMessage = el('p', { class: 'error-message' })
    this.errorDetailText = el('pre', { class: 'error-detail-text' })
    this.errorDetail = el('details', { class: 'error-detail' }, [
      el('summary', { text: this.t('error.details') }),
      this.errorDetailText
    ])
    this.errorCard = el('div', { class: 'error-card', role: 'alert' }, [
      el('h2', { class: 'error-title', text: this.t('error.title') }),
      this.errorMessage,
      this.errorDetail
    ])
    this.errorCard.style.display = 'none'
    this.root.append(this.errorCard)

    this.reloadBadge = el('div', { class: 'reload-badge', text: this.t('app.reloaded') })
    this.root.append(this.reloadBadge)
    this.toast = el('div', { class: 'toast' })
    this.root.append(this.toast)

    this.viewer.mount(canvasHost)
    window.addEventListener('keydown', this.onKeyDown)
    this.resizeObserver =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => this.viewer.resize())
        : null
    this.resizeObserver?.observe(this.root)
    this.sync(this.viewer.getState())
  }

  // ------------------------------------------------------------ state

  /** Reflects viewer state in the toolbar, inspector and animation controls. */
  sync(state: ViewerState): void {
    for (const preset of PRESETS) {
      this.presetButtons.get(preset)?.classList.toggle('is-on', state.preset === preset)
    }
    this.toggleButtons.get('wireframe')?.classList.toggle('is-on', state.wireframe)
    this.toggleButtons.get('grid')?.classList.toggle('is-on', state.grid)
    this.toggleButtons.get('axes')?.classList.toggle('is-on', state.axes)
    this.toggleButtons.get('bounds')?.classList.toggle('is-on', state.bounds)
    this.toggleButtons.get('rotate')?.classList.toggle('is-on', state.autorotate)
    this.toggleButtons.get('inspector')?.classList.toggle('is-on', this.inspectorOpen)
    this.lightingSelect.value = state.lighting
    this.backgroundSelect.value = state.background
    this.projectionButton.classList.toggle('is-on', state.projection === 'orthographic')
    this.projectionButton.title = `${this.t(
      state.projection === 'orthographic' ? 'camera.orthographic' : 'camera.perspective'
    )} (P)`

    if (state.animations > 0) {
      this.timeSlider.max = String(Math.max(state.duration, 0.001))
      this.timeSlider.value = String(Math.min(state.time, state.duration))
      this.timeLabel.textContent = `${state.time.toFixed(2)}s / ${state.duration.toFixed(2)}s`
      // Playback updates every frame while an animation runs; only swap the SVG when it changes.
      if (state.playing !== this.lastPlaying) {
        this.lastPlaying = state.playing
        this.playButton.replaceChildren(icon(state.playing ? 'pause' : 'play'))
        this.playButton.title = this.t(state.playing ? 'animation.pause' : 'animation.play')
        this.playButton.setAttribute('aria-label', this.playButton.title)
      }
    }
  }

  setInspectorOpen(open: boolean): void {
    this.inspectorOpen = open
    this.inspector.classList.toggle('is-open', open)
    this.root.classList.toggle('inspector-open', open)
    this.toggleButtons.get('inspector')?.classList.toggle('is-on', open)
  }

  toggleInspector(): void {
    this.setInspectorOpen(!this.inspectorOpen)
  }

  isInspectorOpen(): boolean {
    return this.inspectorOpen
  }

  // ------------------------------------------------------------ model info

  setModel(model: LoadedModel, format: ModelFormat, fileType?: string): void {
    const stats = model.stats
    this.formatBadge.textContent = (fileType ?? format).toUpperCase()
    const counts: string[] = []
    if (stats.triangles > 0) {
      counts.push(`${formatCount(stats.triangles)} ${this.t('hud.triangles')}`)
    }
    if (stats.points > 0) {
      counts.push(`${formatCount(stats.points)} ${this.t('hud.points')}`)
    }
    if (counts.length === 0) {
      counts.push(`${formatCount(stats.meshes)} ${this.t('hud.meshes')}`)
    }
    this.statTriangles.textContent = counts.join(' · ')
    this.statSize.textContent = formatByteSize(stats.byteLength)

    this.infoGrid.innerHTML = ''
    const rows: [MessageKey, string][] = [
      ['field.format', format.toUpperCase()],
      ['field.size', formatByteSize(stats.byteLength)],
      ['field.dimensions', `${stats.dimensions.x.toFixed(2)} × ${stats.dimensions.y.toFixed(2)} × ${stats.dimensions.z.toFixed(2)}`],
      ['field.meshes', formatCount(stats.meshes)],
      ['field.triangles', formatCount(stats.triangles)],
      ['field.vertices', formatCount(stats.vertices)],
      ['field.materials', formatCount(stats.materials)],
      ['field.textures', formatCount(stats.textures)],
      ['field.nodes', formatCount(stats.nodes)],
      ['field.animations', formatCount(stats.animations)]
    ]
    if (stats.points > 0) {
      rows.splice(6, 0, ['field.points', formatCount(stats.points)])
    }
    for (const [key, value] of rows) {
      this.infoGrid.append(
        el('div', { class: 'info-row' }, [
          el('dt', { class: 'info-key', text: this.t(key) }),
          el('dd', { class: 'info-value', text: value })
        ])
      )
    }

    this.warnings = model.warnings.map((key) => this.messageFor(key, model))
    this.warningList.innerHTML = ''
    if (this.warnings.length > 0) {
      for (const warning of this.warnings) {
        this.warningList.append(el('p', { class: 'warning-item', text: warning }))
      }
      this.warningPill.style.display = ''
      this.warningPill.title = this.warnings.join('\n')
      this.warningPill.setAttribute('aria-label', this.warnings[0] ?? '')
    } else {
      this.warningPill.style.display = 'none'
    }

    this.clipSelect.innerHTML = ''
    model.animations.forEach((clip, index) => {
      this.clipSelect.append(
        el('option', { text: clip.name || `${this.t('animation.clip')} ${index + 1}`, value: String(index) })
      )
    })
    this.animationSection.style.display = model.animations.length > 0 ? '' : 'none'

    this.setTree(model.hierarchy)
  }

  private messageFor(key: MessageKey, model: LoadedModel): string {
    if (key === 'warning.externalTextures') {
      return this.t(key, { count: model.externalTextureCount })
    }
    return this.t(key)
  }

  private setTree(nodes: SceneNodeInfo[]): void {
    this.treeHost.innerHTML = ''
    if (nodes.length === 0) {
      this.treeHost.append(el('p', { class: 'tree-empty', text: this.t('tree.empty') }))
      return
    }
    const build = (list: SceneNodeInfo[], depth: number): HTMLUListElement => {
      const ul = el('ul', { class: 'tree' })
      for (const node of list) {
        const row = el('div', { class: 'tree-row' })
        const eye = el('button', { class: 'tree-eye', type: 'button' })
        let visible = node.visible
        // Rendering the tree must not touch the viewer: building the DOM for N nodes used to
        // walk the whole scene N times. Only a click mutates visibility.
        const updateEye = (): void => {
          eye.classList.toggle('is-off', !visible)
          eye.title = this.t(visible ? 'tree.hide' : 'tree.show')
          eye.setAttribute('aria-label', eye.title)
          eye.replaceChildren(icon(visible ? 'eye' : 'eyeOff'))
        }
        updateEye()
        eye.addEventListener('click', (event) => {
          event.stopPropagation()
          visible = !visible
          updateEye()
          this.viewer.setNodeVisible(node.id, visible)
        })
        const name = el('button', {
          class: 'tree-name',
          type: 'button',
          text: node.name,
          title: `${node.name} · ${node.type} · ${this.t('tree.focus')}`
        })
        name.addEventListener('click', () => this.viewer.focusNode(node.id))
        row.append(eye, name)
        if (node.triangles > 0) {
          row.append(el('span', { class: 'tree-count', text: formatCount(node.triangles) }))
        }
        const item = el('li', { class: 'tree-item' }, [row])
        if (node.children.length > 0) {
          const details = el('details', { class: 'tree-group' })
          details.open = depth < 1
          details.append(el('summary', { class: 'tree-summary' }), build(node.children, depth + 1))
          item.append(details)
        }
        ul.append(item)
      }
      return ul
    }
    this.treeHost.append(build(nodes, 0))
  }

  // ------------------------------------------------------------ overlays

  setLoading(visible: boolean, label?: string): void {
    this.loadingOverlay.classList.toggle('is-visible', visible)
    if (label) {
      this.loadingLabel.textContent = label
    }
  }

  setError(message: string | null, detail?: string): void {
    if (!message) {
      this.errorCard.style.display = 'none'
      return
    }
    this.errorMessage.textContent = message
    if (detail) {
      this.errorDetailText.textContent = detail
      this.errorDetail.style.display = ''
    } else {
      this.errorDetailText.textContent = ''
      this.errorDetail.style.display = 'none'
    }
    this.errorCard.style.display = ''
  }

  flashReloaded(): void {
    this.reloadBadge.classList.add('is-visible')
    if (this.badgeTimer !== null) {
      window.clearTimeout(this.badgeTimer)
    }
    this.badgeTimer = window.setTimeout(() => {
      this.reloadBadge.classList.remove('is-visible')
      this.badgeTimer = null
    }, 1600)
  }

  showToast(text: string): void {
    this.toast.textContent = text
    this.toast.classList.add('is-visible')
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer)
    }
    this.toastTimer = window.setTimeout(() => {
      this.toast.classList.remove('is-visible')
      this.toastTimer = null
    }, 2200)
  }

  dispose(): void {
    window.removeEventListener('keydown', this.onKeyDown)
    this.resizeObserver?.disconnect()
    if (this.badgeTimer !== null) window.clearTimeout(this.badgeTimer)
    if (this.toastTimer !== null) window.clearTimeout(this.toastTimer)
    this.root.remove()
  }

  // ------------------------------------------------------------ keyboard

  private handleKey(event: KeyboardEvent): void {
    if (event.metaKey || event.ctrlKey || event.altKey) {
      return
    }
    const target = event.target as HTMLElement | null
    const tag = target?.tagName?.toLowerCase() ?? ''
    if (tag === 'input' || tag === 'select' || tag === 'textarea' || target?.isContentEditable) {
      return
    }
    // Leave Space to the focused control: buttons and links activate natively on Space, and
    // hijacking it would break keyboard access to the toolbar (Snapshot included).
    if (
      (event.key === ' ' || event.key === 'Spacebar') &&
      (tag === 'button' || tag === 'a' || target?.getAttribute('role') === 'button')
    ) {
      return
    }
    const key = event.key.toLowerCase()
    if (key === '0' || key === 'r') {
      this.viewer.setPreset('iso')
    } else if (key === '1') {
      this.viewer.setPreset('front')
    } else if (key === '2') {
      this.viewer.setPreset('right')
    } else if (key === '3') {
      this.viewer.setPreset('top')
    } else if (key === '4') {
      this.viewer.setPreset('back')
    } else if (key === 'p') {
      this.viewer.toggleProjection()
    } else if (key === 'w') {
      this.viewer.toggleWireframe()
    } else if (key === 'g') {
      this.viewer.setGrid(!this.viewer.getState().grid)
    } else if (key === 'x') {
      this.viewer.setAxes(!this.viewer.getState().axes)
    } else if (key === 'b') {
      this.viewer.setBounds(!this.viewer.getState().bounds)
    } else if (key === 'i') {
      this.toggleInspector()
    } else if (key === ' ' || key === 'spacebar') {
      if (this.viewer.getState().animations > 0) {
        this.viewer.togglePlayback()
      } else {
        this.viewer.toggleAutoRotate()
      }
    } else {
      return
    }
    event.preventDefault()
  }
}

function presetKeys(preset: CameraPreset): MessageKey {
  return PRESET_KEYS[preset]
}
