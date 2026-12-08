/**
 * Bilingual labels and messages. The editor follows Orca's UI locale: a tag that starts with
 * `zh` is Chinese, anything else English. Pure, so it runs in Node tests too.
 */

export type Locale = 'zh' | 'en'

const en = {
  'app.title': '3D Viewer',
  'app.empty': 'This file is empty, so there is nothing to show.',
  'app.unsupported': 'This file does not look like a 3D model Orca can open.',
  'app.loading': 'Loading model…',
  'app.reloaded': 'Reloaded',
  'app.noWebgl': 'This computer cannot start WebGL, so the 3D view is unavailable.',
  'app.contextLost': 'The graphics context was lost. Rebuilding the view…',

  'hud.triangles': 'triangles',
  'hud.vertices': 'vertices',
  'hud.points': 'points',
  'hud.meshes': 'meshes',

  'toolbar.fit': 'Frame the model',
  'toolbar.camera': 'Camera',
  'toolbar.projection': 'Switch perspective / orthographic',
  'toolbar.wireframe': 'Wireframe',
  'toolbar.grid': 'Grid',
  'toolbar.axes': 'Axes',
  'toolbar.bounds': 'Bounding box',
  'toolbar.rotate': 'Auto-rotate',
  'toolbar.snapshot': 'Save snapshot (PNG)',
  'toolbar.inspector': 'Inspector',
  'toolbar.lighting': 'Lighting',
  'toolbar.background': 'Background',

  'camera.iso': 'Iso',
  'camera.front': 'Front',
  'camera.back': 'Back',
  'camera.left': 'Left',
  'camera.right': 'Right',
  'camera.top': 'Top',
  'camera.bottom': 'Bottom',
  'camera.perspective': 'Perspective',
  'camera.orthographic': 'Orthographic',

  'lighting.studio': 'Studio',
  'lighting.bright': 'Bright',
  'lighting.dramatic': 'Dramatic',
  'lighting.flat': 'Flat',

  'background.auto': 'Auto',
  'background.dark': 'Dark',
  'background.light': 'Light',
  'background.checker': 'Checker',

  'inspector.title': 'Inspector',
  'inspector.model': 'Model info',
  'inspector.scene': 'Scene tree',
  'inspector.animation': 'Animation',
  'inspector.close': 'Close inspector',
  'inspector.noWarnings': 'No warnings',

  'field.format': 'Format',
  'field.size': 'File size',
  'field.dimensions': 'Dimensions',
  'field.meshes': 'Meshes',
  'field.triangles': 'Triangles',
  'field.vertices': 'Vertices',
  'field.points': 'Points',
  'field.materials': 'Materials',
  'field.textures': 'Textures',
  'field.nodes': 'Nodes',
  'field.animations': 'Animations',
  'field.visibility': 'Visible',

  'animation.clip': 'Clip',
  'animation.play': 'Play',
  'animation.pause': 'Pause',
  'animation.speed': 'Speed',
  'animation.time': 'Time',
  'animation.none': 'This model has no animations',

  'hint.orbit': 'Drag to orbit',
  'hint.pan': 'Right-drag to pan',
  'hint.zoom': 'Scroll to zoom',
  'hint.keys': 'Keys: 0/R iso · 1 front · 2 side · 3 top · 4 back · P projection · W wireframe · G grid · X axes · B bounds · I inspector · Space rotate',

  'error.title': 'Cannot show this model',
  'error.details': 'Details',
  'error.parse': 'The file could not be read as {format}. It may be damaged or use an unsupported variant.',
  'error.externalBuffers':
    'This .gltf points at external buffer files ({files}). Orca\u2019s sandbox cannot read files beside the model, so export it as .glb (or embed the buffers) and try again.',
  'error.draco':
    'This model needs {extension} compression, which needs a decoder this offline viewer does not bundle. Re-export it without mesh compression, or as .glb.',
  'error.noGeometry': 'The file loaded but contains no visible geometry.',
  'error.tooLarge': 'This model is too large to display in the editor.',
  'error.snapshot': 'The snapshot could not be saved.',
  'error.saveAsUnavailable': 'Orca cannot open a save dialog for this editor, so the snapshot was not saved.',
  'error.webgl': 'WebGL is unavailable in this frame.',

  'warning.externalTextures':
    'Some textures live in separate files ({count}); they were replaced with a neutral pixel so the geometry still renders.',
  'warning.objMaterials': 'This .obj references an .mtl material file, which the viewer does not load, so a default material is used.',
  'warning.normals': 'The file had no normals; they were computed for smooth shading.',

  'status.saved': 'Snapshot saved',
  'status.cancelled': 'Snapshot cancelled',
  'status.reloadFailed': 'Reload failed; showing the previous model.',

  'tree.empty': 'No nodes',
  'tree.show': 'Show',
  'tree.hide': 'Hide',
  'tree.focus': 'Focus in view'
} as const

export type MessageKey = keyof typeof en

/** Chinese copy for every English key; the type makes a missing translation a compile error. */
const zh: Record<MessageKey, string> = {
  'app.title': '3D 查看器',
  'app.empty': '这个文件是空的，没有可以显示的内容。',
  'app.unsupported': '这个文件看起来不是 Orca 能打开的 3D 模型。',
  'app.loading': '正在加载模型…',
  'app.reloaded': '已重新加载',
  'app.noWebgl': '这台电脑无法启用 WebGL，暂时不能显示 3D 视图。',
  'app.contextLost': '图形上下文丢失，正在重建视图…',

  'hud.triangles': '三角面',
  'hud.vertices': '顶点',
  'hud.points': '点',
  'hud.meshes': '网格',

  'toolbar.fit': '对准模型',
  'toolbar.camera': '视角',
  'toolbar.projection': '切换透视 / 正交',
  'toolbar.wireframe': '线框',
  'toolbar.grid': '网格',
  'toolbar.axes': '坐标轴',
  'toolbar.bounds': '包围盒',
  'toolbar.rotate': '自动旋转',
  'toolbar.snapshot': '保存截图（PNG）',
  'toolbar.inspector': '检查器',
  'toolbar.lighting': '灯光',
  'toolbar.background': '背景',

  'camera.iso': '等轴',
  'camera.front': '正面',
  'camera.back': '背面',
  'camera.left': '左侧',
  'camera.right': '右侧',
  'camera.top': '顶部',
  'camera.bottom': '底部',
  'camera.perspective': '透视',
  'camera.orthographic': '正交',

  'lighting.studio': '影棚',
  'lighting.bright': '明亮',
  'lighting.dramatic': '戏剧',
  'lighting.flat': '平光',

  'background.auto': '跟随主题',
  'background.dark': '深色',
  'background.light': '浅色',
  'background.checker': '棋盘格',

  'inspector.title': '检查器',
  'inspector.model': '模型信息',
  'inspector.scene': '场景树',
  'inspector.animation': '动画',
  'inspector.close': '关闭检查器',
  'inspector.noWarnings': '没有警告',

  'field.format': '格式',
  'field.size': '文件大小',
  'field.dimensions': '尺寸',
  'field.meshes': '网格数',
  'field.triangles': '三角面',
  'field.vertices': '顶点',
  'field.points': '点',
  'field.materials': '材质',
  'field.textures': '贴图',
  'field.nodes': '节点',
  'field.animations': '动画',
  'field.visibility': '可见',

  'animation.clip': '片段',
  'animation.play': '播放',
  'animation.pause': '暂停',
  'animation.speed': '速度',
  'animation.time': '时间',
  'animation.none': '这个模型没有动画',

  'hint.orbit': '拖拽旋转',
  'hint.pan': '右键平移',
  'hint.zoom': '滚轮缩放',
  'hint.keys':
    '快捷键：0/R 等轴 · 1 正面 · 2 侧面 · 3 顶部 · 4 背面 · P 投影 · W 线框 · G 网格 · X 坐标轴 · B 包围盒 · I 检查器 · 空格 自动旋转',

  'error.title': '无法显示这个模型',
  'error.details': '详细信息',
  'error.parse': '无法按 {format} 读取这个文件，它可能已损坏，或使用了暂不支持的变体。',
  'error.externalBuffers':
    '这个 .gltf 引用了外部的缓冲区文件（{files}）。Orca 的沙箱无法读取模型旁边的文件，请导出为 .glb（或把缓冲区嵌入文件）后再打开。',
  'error.draco':
    '这个模型需要 {extension} 压缩，离线查看器没有内置对应的解码器。请重新导出为不带网格压缩的文件，或导出为 .glb。',
  'error.noGeometry': '文件已经读入，但没有可见的几何体。',
  'error.tooLarge': '这个模型太大，编辑器里无法显示。',
  'error.snapshot': '截图保存失败。',
  'error.saveAsUnavailable': 'Orca 无法为这个编辑器打开保存对话框，所以截图没有保存。',
  'error.webgl': '当前窗口无法使用 WebGL。',

  'warning.externalTextures': '部分贴图保存在单独的文件里（{count} 个），已用中性像素替代，几何体照常显示。',
  'warning.objMaterials': '这个 .obj 引用了 .mtl 材质文件，查看器不加载它，因此使用默认材质。',
  'warning.normals': '文件没有法线，已计算法线以获得平滑着色。',

  'status.saved': '截图已保存',
  'status.cancelled': '已取消截图',
  'status.reloadFailed': '重新加载失败，仍显示上一个模型。',

  'tree.empty': '没有节点',
  'tree.show': '显示',
  'tree.hide': '隐藏',
  'tree.focus': '在视图中聚焦'
}

export const messages: Record<Locale, Record<MessageKey, string>> = { en, zh }

/** `zh-CN`, `zh_Hant`, `ZH` -> `zh`; everything else -> `en`. */
export function resolveLocale(tag?: string | null): Locale {
  if (typeof tag !== 'string' || tag.trim() === '') {
    return 'en'
  }
  return /^zh/i.test(tag.trim()) ? 'zh' : 'en'
}

export type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string

/** A translator for one locale, with `{name}` placeholders filled from `vars`. */
export function createTranslator(tag?: string | null): Translate {
  const locale = resolveLocale(tag)
  const dictionary = messages[locale]
  return (key, vars) => {
    const template = dictionary[key] ?? messages.en[key] ?? key
    if (!vars) {
      return template
    }
    return template.replace(/\{(\w+)\}/g, (match, name: string) =>
      Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match
    )
  }
}
